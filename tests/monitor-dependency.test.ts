import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  DependencyProbe,
  DependencyWatch,
  monitorDependency,
} from "../tools/monitor-dependency.ts";

type Available = Extract<typeof DependencyProbe.Type, { result: "available" }>;
type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"ServiceDependencySlot", typeof DependencyWatch.Type.slot>,
  Has<"DependencyMeasuredAt", typeof DependencyProbe.Type.measuredAt>,
  Has<"CliDigest", Available["watch"]["expectedCli"]>,
  Has<"CliDigest", Available["activeCli"]>,
];

const now = 1800000000000;
const routes = {
  scope: {
    organizationId: "demo",
    projectId: "shop",
    serviceId: "api",
    environment: "production",
    operation: "release-42",
  },
  observer: "service:monitor.access",
  candidate: { generation: 42, artifactDigest: "a".repeat(64) },
  serving: { generation: 41, artifactDigest: "b".repeat(64) },
} as const;
const pulse = { ...routes, receivedAt: now };
const binding = { routes, owner: "user:owner", slot: 1 } as const;
const git = { ...binding, kind: "git" } as const;
const runner = {
  ...binding,
  kind: "runner",
  expectedCli: "c".repeat(64),
} as const;
const available = {
  watch: runner,
  measuredAt: now,
  result: "available",
  activeCli: runner.expectedCli,
} as const satisfies typeof DependencyProbe.Encoded;
const passed = {
  watch: git,
  measuredAt: now,
  result: "passed",
} as const satisfies typeof DependencyProbe.Encoded;
const compare = (
  watch: unknown,
  attempts: ReadonlyArray<unknown>,
  receipt: unknown = pulse,
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(now);
    return yield* monitorDependency(watch, receipt, attempts);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

test.each([
  ["git", "source-read-failure", "verify-repository-read"],
  ["webhook", "missed-change", "verify-event-receipt"],
  ["registry", "pull-failure", "verify-artefact-pull"],
  ["tunnel", "backend-unreachable", "verify-tunnel-route"],
  ["runner", "build-failure", "verify-runner-and-version"],
] as const)(
  "a %s failure points to the owner and the scoped retest",
  async (kind, risk, retest) => {
    const watch = kind === "runner" ? runner : { ...binding, kind };
    const failed = { watch, measuredAt: now - 1, result: "failed" } as const;
    const retested = watch.kind === "runner" ? available : { ...passed, watch };
    for (const sample of [failed, retested])
      expect(
        Schema.encodeSync(DependencyProbe)(
          Schema.decodeSync(DependencyProbe)(sample),
        ),
      ).toEqual(sample);
    expect(await compare(watch, [failed])).toMatchObject({
      watch,
      risk,
      retest,
      advisory: true,
      progression: "hold",
      customerImpact: "unknown",
      recoveryDecision: "not-made",
      recommendation: "check-dependency",
      result: "failed",
      lastReliable: { measuredAt: now - 1, result: "failed" },
    });
    expect(await compare(watch, [failed, retested])).toMatchObject({
      advisory: true,
      progression: "not-assessed",
      customerImpact: "unknown",
      recoveryDecision: "not-made",
      recommendation: "none",
      result: "passed",
      lastReliable: { measuredAt: now, result: "passed" },
    });
  },
);

test("compare the running executable with the independent pin and retain skew across failed contact", async () => {
  const activeCli = "d".repeat(64);
  const skew = { ...available, activeCli, measuredAt: now - 2 };
  const lastReliable = {
    activeCli,
    measuredAt: now - 2,
    result: "version-skew",
  };
  expect(await compare(runner, [skew])).toMatchObject({
    watch: runner,
    result: "version-skew",
    lastReliable,
    progression: "hold",
    recommendation: "check-dependency",
  });
  expect(
    await compare(runner, [
      skew,
      { watch: runner, measuredAt: now - 1, result: "unreachable" },
      { watch: runner, measuredAt: now, result: "unreachable" },
    ]),
  ).toMatchObject({
    result: "unreachable",
    lastReliable,
    progression: "hold",
    latest: { measuredAt: now, result: "unreachable" },
  });
  expect(
    await compare({ ...runner, expectedCli: activeCli }, [skew]),
  ).toMatchObject({
    result: "unknown",
    lastReliable: null,
    progression: "hold",
  });
});

test.each(["failed", "unreachable"] as const)(
  "a pass cannot conceal a later %s probe",
  async (result) => {
    const earlier = { ...passed, measuredAt: now - 1 };
    const latest = { measuredAt: now, result };
    expect(
      await compare(git, [earlier, { watch: git, ...latest }]),
    ).toMatchObject({
      result,
      latest,
      lastReliable:
        result === "failed"
          ? latest
          : { measuredAt: now - 1, result: "passed" },
      progression: "hold",
      recommendation: "check-dependency",
    });
  },
);

test("heartbeat and measurement expire independently at sixty seconds", async () => {
  const oldest = now - 60000;
  expect(
    await compare(git, [{ ...passed, measuredAt: oldest + 1 }], {
      ...pulse,
      receivedAt: oldest + 1,
    }),
  ).toMatchObject({ result: "passed" });
  expect(await compare(git, [{ ...passed, measuredAt: oldest }])).toMatchObject(
    {
      result: "unknown",
      heartbeat: "current",
      lastReliable: { measuredAt: oldest, result: "passed" },
      progression: "hold",
    },
  );
  for (const receipt of [
    null,
    { ...pulse, receivedAt: oldest },
    { ...pulse, receivedAt: now + 1 },
    { ...pulse, observer: "service:other.access" },
    { ...pulse, serving: null },
  ])
    expect(await compare(git, [passed], receipt)).toMatchObject({
      result: "unknown",
      recommendation: "alert-observer-loss",
      progression: "hold",
      lastReliable: { measuredAt: now, result: "passed" },
    });
});

test("a gap, replay or unrelated probe cannot restore a previous pass", async () => {
  const first = { ...passed, measuredAt: now - 1 };
  const marker = "PRIVATE-CANARY";
  for (const sample of [
    null,
    first,
    { ...first, result: "failed" },
    { ...passed, measuredAt: now - 2 },
    { ...passed, measuredAt: now + 1 },
    { ...passed, provider: marker },
    { ...passed, activeCli: runner.expectedCli },
    ...[
      { slot: 2 },
      { owner: "user:other" },
      { kind: "webhook" },
      {
        routes: {
          ...routes,
          scope: { ...routes.scope, projectId: "unrelated" },
        },
      },
      { routes: { ...routes, candidate: routes.serving } },
      { routes: { ...routes, serving: null } },
      { routes: { ...routes, observer: "service:other.access" } },
    ].map((patch) => ({ ...passed, watch: { ...git, ...patch } })),
  ]) {
    const reply = await compare(git, [first, sample, passed]);
    expect(reply).toMatchObject({
      result: "unknown",
      progression: "hold",
      latest: null,
      lastReliable: { measuredAt: now - 1, result: "passed" },
    });
    expect(JSON.stringify(reply)).not.toContain(marker);
  }
  for (const attempts of [
    [],
    [3, 2, 1, 0].map((age) => ({ ...passed, measuredAt: now - age })),
  ])
    expect(await compare(git, attempts)).toMatchObject({
      result: "unknown",
      lastReliable: null,
      progression: "hold",
    });
});

test("invalid runner records, cross-kind results and provider details fail closed", async () => {
  const marker = "PRIVATE-CANARY";
  for (const watch of [
    binding,
    { ...runner, expectedCli: marker },
    { ...runner, slot: 0 },
    { ...git, expectedCli: runner.expectedCli },
    { ...runner, secret: marker },
  ]) {
    const reply = await compare(watch, [available]);
    expect(reply).toMatchObject({
      recommendation: "check-pins",
      progression: "hold",
    });
    expect(JSON.stringify(reply)).not.toContain(marker);
  }
  for (const sample of [
    { ...passed, watch: runner },
    { ...available, activeCli: marker },
    { ...available, result: "failed" },
    { ...available, measuredAt: 0 },
    { ...available, watch: git },
    { ...available, watch: { ...runner, secret: marker } },
  ]) {
    const reply = await compare(runner, [sample]);
    expect(reply).toMatchObject({
      result: "unknown",
      progression: "hold",
      lastReliable: null,
    });
    expect(JSON.stringify(reply)).not.toContain(marker);
  }
});

test("recheck the clock at the end of the comparison", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      for (const end of [now - 1, Number.NaN, now + 60000]) {
        let first = true;
        const wall = () => {
          if (first) {
            first = false;
            return now;
          }
          return end;
        };
        const reply = yield* monitorDependency(git, pulse, [passed]).pipe(
          Effect.provideService(Clock.Clock, {
            currentTimeMillis: Effect.sync(wall),
            currentTimeMillisUnsafe: wall,
            currentTimeNanos: clock.currentTimeNanos,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
          }),
        );
        expect(reply).toMatchObject({
          progression: "hold",
          recommendation: end > now ? "alert-observer-loss" : "check-clock",
        });
      }
    }),
  ));
