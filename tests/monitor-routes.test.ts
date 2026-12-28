import { expect, test } from "bun:test";

import { type Brand, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Principal } from "../src/release/index.ts";
import { limits } from "../tools/diagnostic-snapshot.ts";
import { Heartbeat, monitorRoutes, Watch } from "../tools/monitor-routes.ts";

const now = 1_800_000_000_000;
const scope = {
  organizationId: "demo",
  projectId: "shop",
  serviceId: "api",
  environment: "production",
  operation: "release-42",
} as const;
const target = {
  scope,
  candidate: { generation: 42, artifactDigest: "a".repeat(64) },
  serving: { generation: 41, artifactDigest: "b".repeat(64) },
};
const observer = Principal.make("service:monitor.access");
const pins = { ...target, observer } satisfies typeof Watch.Encoded;
const pulse = { ...pins, receivedAt: now - 1 };
const boundary = {
  advisory: true,
  recoveryDecision: "not-made",
  customerImpact: "unknown",
} as const;
const passing = { status: 200, outcome: "success" };
const lost = { status: null, outcome: "unreachable" };
const failed = { status: 503, outcome: "unknown" };
const canary = "CANARY-SHOULD-NOT-APPEAR";

type Reading = {
  readonly status: number | null;
  readonly outcome: string;
} | null;
function documentAt(
  at: number,
  candidate: Reading = passing,
  serving: Reading = passing,
) {
  const reading = (route: "candidate" | "serving", sample: Reading) =>
    sample === null
      ? []
      : [
          {
            scope,
            release: target[route],
            route,
            at,
            body: canary,
            ...sample,
          },
        ];
  return {
    ...target,
    capturedAt: at,
    sources: {
      routes: {
        state: "captured",
        startedAt: at,
        completedAt: at,
        records: [
          ...reading("candidate", candidate),
          ...reading("serving", serving),
        ],
      },
    },
  };
}

const windowOf = (input: unknown) => ({
  observer,
  body: new Blob([JSON.stringify(input)]).stream(),
});
const replay = (documents: readonly unknown[], receipt: unknown = pulse) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      return yield* monitorRoutes(pins, receipt, documents.map(windowOf));
    }).pipe(Effect.provide(TestClock.layer())),
  );

test("a fresh candidate and a degraded serving route stay distinct", async () => {
  const result = await replay([documentAt(now, passing, failed)]);
  expect(result).toMatchObject({
    ...boundary,
    heartbeat: "current",
    accepted: true,
    progression: "hold",
    recommendation: "check-serving-route",
    candidate: { status: "healthy" },
    serving: { status: "unhealthy", lastReliable: { ...failed, at: now } },
  });
  expect(JSON.stringify(result)).not.toContain(canary);
});

test("HTTP 200 can fail and a later check can recover without erasing the transient failure", async () => {
  const error = { status: 200, outcome: "failure" };
  const first = documentAt(now - 3, error);
  const retry = documentAt(now - 2, lost);
  expect(await replay([first])).toMatchObject({
    ...boundary,
    candidate: { status: "unhealthy" },
    serving: { status: "healthy" },
    recommendation: "check-candidate-route",
    progression: "hold",
  });
  expect(await replay([first, retry])).toMatchObject({
    ...boundary,
    candidate: {
      status: "unreachable",
      lastReliable: { ...error, at: now - 3 },
    },
    progression: "hold",
  });
  expect(await replay([first, retry, documentAt(now)])).toMatchObject({
    ...boundary,
    candidate: {
      status: "healthy",
      samples: [error, lost, passing],
      lastReliable: { ...passing, at: now },
    },
    progression: "not-assessed",
    recommendation: "none",
  });
});

test("the observer cannot refresh its own heartbeat with a healthy report", async () => {
  const document = { ...documentAt(now), receipt: pulse };
  for (const [heartbeat, receipt] of [
    ["missing", null],
    ["expired", { ...pulse, receivedAt: now - 60_000 }],
    ["invalid", { ...pulse, receivedAt: now + 1 }],
    ["invalid", { ...pulse, observer: "service:other.access" }],
    ["invalid", { ...pulse, scope: { ...scope, projectId: "other" } }],
    ["invalid", { ...pulse, serving: target.candidate }],
    ["invalid", { ...pulse, candidate: target.serving }],
  ] as const) {
    expect(await replay([document], receipt)).toMatchObject({
      ...boundary,
      heartbeat,
      recommendation: "alert-observer-loss",
      progression: "hold",
      candidate: { status: "unknown", lastReliable: { ...passing, at: now } },
      serving: { status: "unknown", lastReliable: { ...passing, at: now } },
    });
  }
  expect(await replay([], null)).toMatchObject({
    ...boundary,
    heartbeat: "missing",
    recommendation: "alert-observer-loss",
    progression: "hold",
    candidate: { status: "unknown", lastReliable: null },
  });
});

test("a fresh heartbeat cannot refresh stale, missing or inconclusive route samples", async () => {
  const earlier = documentAt(now - 60_000);
  for (const windows of [
    [{ ...earlier, capturedAt: now }],
    [earlier, documentAt(now, null)],
    [earlier, documentAt(now, { status: 200, outcome: "unknown" })],
  ]) {
    expect(
      await replay(windows, { ...pulse, receivedAt: now - 59_999 }),
    ).toMatchObject({
      ...boundary,
      heartbeat: "current",
      progression: "hold",
      candidate: {
        status: "unknown",
        lastReliable: { ...passing, at: earlier.capturedAt },
      },
    });
  }
});

test("contradictions stay unknown on the affected route alone", async () => {
  const prior = documentAt(now - 100);
  const conflict = documentAt(now);
  conflict.sources.routes.records.push({
    scope,
    release: target.candidate,
    route: "candidate",
    at: now,
    body: canary,
    ...failed,
  });
  expect(await replay([prior, conflict])).toMatchObject({
    ...boundary,
    progression: "hold",
    recommendation: "check-candidate-route",
    candidate: {
      status: "unknown",
      lastReliable: { ...passing, at: prior.capturedAt },
    },
    serving: { status: "healthy" },
  });
});

test("a rejected, replayed or foreign window never leaves earlier success current", async () => {
  const first = documentAt(now - 100);
  const last = documentAt(now);
  const mixed = documentAt(now);
  mixed.sources.routes.records.push({
    scope,
    release: target.candidate,
    route: "candidate",
    at: now,
    body: canary,
    status: 0,
    outcome: "failure",
  });
  for (const invalid of [
    mixed,
    first,
    documentAt(now - 101),
    { ...first, capturedAt: now },
    { ...last, scope: { ...scope, operation: "other" } },
    { ...last, candidate: target.serving },
    { ...last, serving: null },
    documentAt(now + 1),
    canary,
  ]) {
    const result = await replay([first, invalid]);
    expect(result).toMatchObject({
      ...boundary,
      accepted: false,
      progression: "hold",
      recommendation: "check-windows",
      candidate: {
        status: "unknown",
        lastReliable: { ...passing, at: first.capturedAt },
      },
    });
    expect(JSON.stringify(result)).not.toContain(canary);
  }
  expect(await replay([first, first, first, last])).toMatchObject({
    ...boundary,
    accepted: false,
    progression: "hold",
    candidate: { status: "unknown", lastReliable: null },
  });
});

test("independent clock ages the receipt while a window stalls", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const body = new ReadableStream<Uint8Array>();
      const [result] = yield* Effect.all(
        [
          monitorRoutes(
            pins,
            { ...pulse, receivedAt: now - 60_000 + limits.stdinMs },
            [{ observer, body }],
          ),
          TestClock.adjust(limits.stdinMs),
        ],
        { concurrency: "unbounded" },
      );
      expect(result).toMatchObject({
        ...boundary,
        heartbeat: "expired",
        accepted: false,
        progression: "hold",
        recommendation: "alert-observer-loss",
      });
      expect(body.locked).toBe(false);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"PrincipalId", typeof Watch.Type.observer>,
  Has<"HeartbeatReceivedAt", typeof Heartbeat.Type.receivedAt>,
];

test("receipt round-trip and refusal of human pins and a different sender", async () => {
  expect(
    Schema.encodeSync(Heartbeat)(Schema.decodeSync(Heartbeat)(pulse)),
  ).toEqual(pulse);
  expect(
    Option.isNone(Schema.decodeOption(Heartbeat)({ ...pulse, receivedAt: 0 })),
  ).toBe(true);
  expect(
    await Effect.runPromise(
      monitorRoutes({ ...pins, observer: "user:owner" }, pulse, []),
    ),
  ).toEqual({
    ...boundary,
    progression: "hold",
    recommendation: "check-pins",
  });
  for (const sender of [observer, Principal.make("service:other.access")]) {
    const result = await Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(now);
        return yield* monitorRoutes(pins, pulse, [
          { ...windowOf(documentAt(now)), observer: sender },
        ]);
      }).pipe(Effect.provide(TestClock.layer())),
    );
    expect(result).toMatchObject({
      heartbeat: "current",
      accepted: sender === observer,
      candidate: { status: sender === observer ? "healthy" : "unknown" },
    });
  }
});

test("reject malformed and overlapping intervals and hidden retries before a final success", async () => {
  const first = documentAt(now - 100, failed);
  const middle = documentAt(now - 10);
  const last = documentAt(now);
  const routes = middle.sources.routes;
  const extra = (at: number) => ({
    scope,
    release: target.candidate,
    route: "candidate",
    at,
    ...failed,
  });
  for (const changed of [
    { startedAt: now - 101 },
    { startedAt: now - 100 },
    { completedAt: now - 11 },
    { completedAt: now },
    { records: null },
    { startedAt: now - 20, records: [extra(now - 20), ...routes.records] },
    { records: [extra(now - 11)] },
    { records: [extra(now - 9)] },
    {
      startedAt: now - 20,
      records: [
        { ...extra(now - 20), route: "serving", release: target.serving },
        ...routes.records,
      ],
    },
    { records: [{ ...extra(now - 10), release: target.serving }] },
  ]) {
    const invalid = {
      ...middle,
      sources: { routes: { ...routes, ...changed } },
    };
    expect(await replay([first, invalid, last])).toMatchObject({
      accepted: false,
      progression: "hold",
      recommendation: "check-windows",
      candidate: {
        status: "unknown",
        lastReliable: { ...failed, at: first.capturedAt },
      },
    });
  }
});

test("an initial candidate can be watched without a serving release", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const initial = { ...pins, serving: null };
      const receipt = { ...pulse, serving: null };
      const input = { ...documentAt(now, passing, null), serving: null };
      expect(
        yield* monitorRoutes(initial, receipt, [windowOf(input)]),
      ).toMatchObject({
        accepted: true,
        candidate: { status: "healthy" },
        serving: null,
        recommendation: "none",
      });
      expect(
        yield* monitorRoutes({ ...initial, extra: true }, receipt, []),
      ).toMatchObject({ recommendation: "check-pins" });
      expect(
        yield* monitorRoutes(initial, { ...receipt, extra: true }, []),
      ).toMatchObject({ heartbeat: "invalid" });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("route comparisons require unambiguous raw JSON and a dedicated source", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const input = documentAt(now);
      const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
      const compact = yield* encode(input);
      const failures = yield* encode(
        documentAt(now, failed).sources.routes.records,
      );
      const compare = (raw: string) =>
        monitorRoutes(pins, pulse, [
          { observer, body: new Blob([raw]).stream() },
        ]);
      expect(yield* compare(compact + "\n")).toMatchObject({
        accepted: true,
        recommendation: "none",
      });
      for (const raw of [
        compact.replace('"records":', '"records":' + failures + ',"records":'),
        " " + compact,
        yield* encode({
          ...input,
          sources: {
            ...input.sources,
            currentLog: {
              state: "captured",
              startedAt: now,
              completedAt: now - 1,
              records: [],
            },
          },
        }),
      ])
        expect(yield* compare(raw)).toMatchObject({
          accepted: false,
          progression: "hold",
          recommendation: "check-windows",
        });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("capture intervals include both probes and start after the previous snapshot", async () => {
  const interval = (at: number) => {
    const input = documentAt(at);
    const routes = input.sources.routes;
    return {
      ...input,
      capturedAt: at + 10,
      sources: {
        routes: {
          ...routes,
          startedAt: at - 10,
          completedAt: at + 5,
          records: routes.records.map((record) =>
            record.route === "serving" ? { ...record, at: at + 1 } : record,
          ),
        },
      },
    };
  };
  const last = interval(now - 10);
  expect(await replay([interval(now - 31), last])).toMatchObject({
    accepted: true,
    recommendation: "none",
  });
  expect(await replay([interval(now - 28), last])).toMatchObject({
    accepted: false,
    progression: "hold",
  });
});
