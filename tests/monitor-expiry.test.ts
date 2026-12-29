import { expect, test } from "bun:test";

import { type Brand, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { ExpiryWatch, monitorExpiry, Retest } from "../tools/monitor-expiry.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"ServiceDependencySlot", typeof ExpiryWatch.Type.slot>,
  Has<"DependencyExpiry", typeof ExpiryWatch.Type.expiresAt>,
  Has<"RenewalWarningAt", typeof ExpiryWatch.Type.warnAt>,
  Has<"DependencyMeasuredAt", typeof Retest.Type.measuredAt>,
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
const selected = {
  routes,
  owner: "user:owner",
  kind: "credential",
  slot: 1,
  warnAt: now,
  expiresAt: now + 86400000,
} as const satisfies typeof ExpiryWatch.Encoded;
const compare = (
  time: number,
  watch: unknown = selected,
  measurement: unknown = { watch, measuredAt: time, result: "passed" },
  pulse: unknown = { ...routes, receivedAt: time },
) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(time);
    return yield* monitorExpiry(watch, pulse, measurement);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise);

test.each([
  ["credential", "access-loss", "verify-authorized-operation"],
  ["domain", "routing-loss", "verify-domain-and-dns"],
  ["certificate", "tls-failure", "verify-tls"],
] as const)(
  "a passing %s check does not move either deadline",
  async (kind, risk, retest) => {
    const watch = { ...selected, kind };
    expect(await compare(now - 1, watch)).toMatchObject({
      renewal: "not-due",
      progression: "not-assessed",
      recommendation: "none",
    });
    expect(await compare(now, watch)).toMatchObject({
      watch,
      risk,
      retest,
      advisory: true,
      renewal: "due",
      result: "passed",
      recommendation: "renew-and-retest",
      progression: "hold",
      recoveryDecision: "not-made",
      customerImpact: "unknown",
    });
    expect(await compare(watch.expiresAt, watch)).toMatchObject({
      renewal: "expired",
      recommendation: "restore-and-retest",
      progression: "hold",
    });
  },
);

test("renewal needs a fresh result for the new dependency under current observation", async () => {
  const renewed = { ...selected, warnAt: now + 1, expiresAt: now + 100000000 };
  const prior = { watch: selected, measuredAt: now, result: "passed" };
  expect(await compare(now, renewed, prior)).toMatchObject({
    result: "unknown",
    last: null,
    progression: "hold",
  });
  expect(
    await compare(now, renewed, { ...prior, watch: renewed, result: "failed" }),
  ).toMatchObject({
    result: "failed",
    recommendation: "check-dependency",
    progression: "hold",
  });
  expect(await compare(now, renewed)).toMatchObject({
    result: "passed",
    recommendation: "none",
    progression: "not-assessed",
  });
  expect(
    await compare(now, selected, { ...prior, measuredAt: now - 60000 }),
  ).toMatchObject({
    heartbeat: "current",
    result: "unknown",
    last: { measuredAt: now - 60000, result: "passed" },
    renewal: "due",
    progression: "hold",
  });
  for (const pulse of [
    null,
    { ...routes, receivedAt: now - 60000 },
    { ...routes, observer: "service:other.access", receivedAt: now },
  ])
    expect(await compare(now, selected, prior, pulse)).toMatchObject({
      result: "unknown",
      renewal: "due",
      recommendation: "alert-observer-loss",
      progression: "hold",
      last: { measuredAt: now, result: "passed" },
    });
});

test("foreign, stale and malformed records never supply an affirmative retest", async () => {
  const check = { watch: selected, measuredAt: now, result: "passed" } as const;
  expect(Schema.encodeSync(Retest)(Schema.decodeSync(Retest)(check))).toEqual(
    check,
  );
  const marker = "PRIVATE-CANARY";
  for (const sample of [
    null,
    { ...check, measuredAt: now + 1 },
    { ...check, provider: marker },
    ...[
      { slot: 2 },
      { owner: "user:other" },
      { kind: "certificate" },
      {
        routes: {
          ...routes,
          scope: { ...routes.scope, projectId: "unrelated" },
        },
      },
    ].map((patch) => ({ ...check, watch: { ...selected, ...patch } })),
  ]) {
    const reply = await compare(now, selected, sample);
    expect(reply).toMatchObject({
      result: "unknown",
      last: null,
      progression: "hold",
    });
    expect(JSON.stringify(reply)).not.toContain(marker);
  }
  for (const patch of [
    { slot: 0 },
    { slot: 1.5 },
    { warnAt: selected.expiresAt },
    { expiresAt: 0 },
    { owner: "" },
    { secret: marker },
  ]) {
    const value = { ...selected, ...patch };
    expect(
      Option.isNone(
        Schema.decodeOption(ExpiryWatch, { onExcessProperty: "error" })(value),
      ),
    ).toBe(true);
    const reply = await compare(now, value);
    expect(reply).toMatchObject({
      recommendation: "check-pins",
      progression: "hold",
    });
    expect(JSON.stringify(reply)).not.toContain(marker);
  }
});
