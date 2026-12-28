import { expect, test } from "bun:test";

import { type Brand, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  collectDiagnostics,
  DiagnosticReader,
  sourceBytes,
  Target,
} from "../tools/collect-diagnostics.ts";
import {
  collectionSources,
  limits,
  Peak,
  TraceDuration,
} from "../tools/diagnostic-snapshot.ts";

const now = 1_800_000_000_000;
const canary = "CANARY-SHOULD-NOT-SURVIVE";
const scope = {
  organizationId: "demo",
  projectId: "shop",
  serviceId: "api",
  environment: "production",
  operation: "release-42",
} as const;
const candidate = { generation: 42, artifactDigest: "a".repeat(64) };
const serving = { generation: 41, artifactDigest: "b".repeat(64) };
const target = { scope, candidate, serving } satisfies typeof Target.Encoded;
const boundary = {
  customerImpact: "unknown",
  containment: "independent-of-capture",
  recoveryDecision: "not-made",
};
const point = { scope, release: candidate, at: now - 20 };
const stop = {
  ...point,
  at: now - 40,
  reason: "OOMKilled",
  restarts: 4,
  exitCode: 137,
  stderr: canary,
};
const request = {
  ...point,
  span: "http",
  durationMs: 42,
  status: 200,
  outcome: "failure",
  excerpt: `ECONNREFUSED password=${canary}`,
  headers: { authorization: canary },
};
const evidence = {
  routes: [
    { ...point, route: "candidate", status: 503, outcome: "unknown" },
    {
      ...point,
      route: "serving",
      release: serving,
      status: 200,
      outcome: "success",
    },
  ],
  previousLog: [
    { ...point, level: "fatal", message: `out of memory ${canary}` },
  ],
  currentLog: [{ ...point, level: "info", message: canary }],
  configuration: [
    { ...point, at: now - 50, key: "memoryLimitMiB", before: 512, after: 128 },
  ],
  events: [{ ...point, reason: "BackOff", exitCode: null }],
  terminations: [stop],
  peaks: [{ ...point, cpuMillicores: 240, memoryMiB: 128, labels: [canary] }],
  workerErrors: [{ ...point, category: "exception", stack: canary }],
  traces: [
    request,
    {
      ...point,
      span: "startup",
      durationMs: 6,
      outcome: "success",
      traceId: canary,
    },
  ],
} satisfies Record<(typeof collectionSources)[number], ReadonlyArray<unknown>>;

type Read = typeof DiagnosticReader.Service.read;
const run = (read: Read, pins: unknown = target) =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      return yield* collectDiagnostics(pins);
    }).pipe(
      Effect.provideService(DiagnosticReader, { read }),
      Effect.provide(TestClock.layer()),
    ),
  );

test("one scoped pass redacts raw records and retains the candidate's first failure", async () => {
  const calls: string[] = [];
  const output = await run((pins, source) => {
    expect(Schema.encodeSync(Target)(pins)).toEqual(target);
    calls.push(source);
    return Effect.succeed(JSON.stringify(evidence[source]));
  });
  expect(calls.toSorted()).toEqual(collectionSources.toSorted());
  expect(output).toMatchObject({
    ...boundary,
    ...target,
    capture: "complete",
    capturedAt: now,
    routeStartedAt: now,
    firstFailure: {
      source: "terminations",
      signal: {
        kind: "termination",
        reason: "OOMKilled",
        restarts: 4,
        exitCode: 137,
      },
    },
    possibleCauses: ["configuration-change", "memory-exhaustion"],
    unavailableSources: [],
  });
  if (output.capture === "rejected") throw new Error("expected a snapshot");
  expect(output.observations).toHaveLength(11);
  const signal = (source: string) =>
    output.observations.find((entry) => entry.source === source)?.signal;
  expect(signal("peaks")).toMatchObject({
    kind: "peak",
    cpuMillicores: 240,
    memoryMiB: 128,
  });
  expect(signal("workerErrors")).toEqual({
    kind: "worker-error",
    category: "exception",
  });
  expect(signal("traces")).toMatchObject({
    kind: "trace",
    span: "http",
    durationMs: 42,
    status: 200,
    outcome: "failure",
    signature: "connection-refused",
  });
  expect(JSON.stringify(output)).not.toContain(canary);
});

test("capture failure cannot prevent independent containment or erase another source", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const events: string[] = [];
      const read: Read = (_, source) => {
        switch (source) {
          case "terminations":
            return Effect.succeed(JSON.stringify([stop]));
          case "workerErrors":
            return Effect.die(canary);
          case "routes":
            return Effect.fail("unavailable");
          case "currentLog":
            return Effect.succeed('["' + "é".repeat(sourceBytes / 2) + '"]');
          case "previousLog":
            return Effect.succeed(canary);
          case "peaks":
          case "traces":
            return Effect.never.pipe(
              Effect.onInterrupt(() =>
                Effect.sync(() => {
                  events.push(source);
                }),
              ),
            );
          case "configuration":
          case "events":
            return Effect.succeed("[]");
        }
      };
      const [snapshot] = yield* Effect.all(
        [
          collectDiagnostics(target).pipe(
            Effect.provideService(DiagnosticReader, { read }),
          ),
          Effect.sync(() => {
            events.push("held");
          }),
          TestClock.adjust(limits.sourceMs),
        ],
        { concurrency: "unbounded" },
      );
      expect(events[0]).toBe("held");
      expect(events.slice(1).toSorted()).toEqual(["peaks", "traces"]);
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(snapshot);
      expect(encoded).not.toContain(canary);
      expect(snapshot).toMatchObject({
        ...boundary,
        capture: "partial",
        capturedAt: now + limits.sourceMs,
        firstFailure: { source: "terminations" },
        unavailableSources: [
          { source: "routes", reason: "unavailable" },
          { source: "currentLog", reason: "too-large" },
          { source: "previousLog", reason: "malformed" },
          { source: "peaks", reason: "timed-out" },
          { source: "workerErrors", reason: "unavailable" },
          { source: "traces", reason: "timed-out" },
        ],
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("scope, timing, role and numeric constraints apply to every additional source", async () => {
  const input = {
    ...evidence,
    terminations: [{ ...stop, scope: { ...scope, operation: "other" } }],
    peaks: [{ ...point, cpuMillicores: -1, memoryMiB: 1 }],
    workerErrors: [{ ...point, at: now + 1, category: "timeout" }],
    traces: [
      { ...request, release: serving },
      {
        ...request,
        role: "serving",
        release: serving,
        status: 503,
        outcome: "success",
      },
      { ...request, span: canary },
    ],
  };
  const output = await run((_, source) =>
    Effect.succeed(JSON.stringify(input[source])),
  );
  expect(output).toMatchObject({
    ...boundary,
    capture: "partial",
    omissions: { scopeMismatch: 2, outsideWindow: 1, malformed: 2 },
  });
  if (output.capture === "rejected") throw new Error("expected a snapshot");
  expect(
    output.observations.filter(({ source }) => source === "traces"),
  ).toMatchObject([
    {
      role: "serving",
      release: serving,
      assessment: "failure",
      signal: { status: 503 },
    },
  ]);
  expect(JSON.stringify(output)).not.toContain(canary);
});

test("raw reader arrays reject duplicate keys and numbers changed by JSON decoding", async () => {
  const valid = JSON.stringify([request]);
  const inspect = (text: string) =>
    run((_, source) =>
      Effect.succeed(
        source === "traces" ? text : JSON.stringify(evidence[source]),
      ),
    );
  expect(await inspect(valid + "\n")).toMatchObject({
    capture: "complete",
    unavailableSources: [],
  });
  for (const raw of [
    valid.replace(
      '"outcome":"failure"',
      '"outcome":"failure","outcome":"success"',
    ),
    valid.replace('"projectId":', '"projectId":"other","projectId":'),
    valid.replace('"durationMs":42', '"durationMs":42.000000000000000001'),
    valid.replace('"durationMs":42', '"durationMs":1e-500'),
    valid.replace('"durationMs":42', '"durationMs":1e400'),
    valid.replace('"durationMs":42', '"durationMs":01'),
    valid + "\n\n",
    " " + valid,
  ]) {
    const snapshot = await inspect(raw);
    expect(snapshot).toMatchObject({
      capture: "partial",
      firstFailure: { source: "terminations" },
      unavailableSources: [{ source: "traces", reason: "malformed" }],
    });
    expect(JSON.stringify(snapshot)).not.toContain(canary);
  }
});

test("a reader can delay cleanup without changing the timeout or losing another source", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(now);
      const read: Read = (_, source) =>
        source === "traces"
          ? Effect.never.pipe(Effect.onInterrupt(() => Effect.sleep(1_000)))
          : Effect.succeed(JSON.stringify(evidence[source]));
      const [snapshot] = yield* Effect.all(
        [
          collectDiagnostics(target).pipe(
            Effect.provideService(DiagnosticReader, { read }),
          ),
          TestClock.adjust(limits.sourceMs + 1_000),
        ],
        { concurrency: "unbounded" },
      );
      expect(snapshot).toMatchObject({
        ...boundary,
        capture: "partial",
        capturedAt: now + limits.sourceMs + 1_000,
        firstFailure: { source: "terminations" },
        unavailableSources: [{ source: "traces", reason: "timed-out" }],
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("compact values that expand on encoding cannot crowd out another source", async () => {
  const packed = "[" + "1e-6,".repeat(1_200) + "0]";
  expect(packed.length).toBeLessThan(sourceBytes);
  const output = await run((_, source) =>
    Effect.succeed(source === "terminations" ? JSON.stringify([stop]) : packed),
  );
  expect(output).toMatchObject({
    capture: "partial",
    firstFailure: { source: "terminations" },
    unavailableSources: collectionSources
      .filter((source) => source !== "terminations")
      .map((source) => ({ source, reason: "malformed" })),
  });
});

test("oversized HTTP text leaves only its classification and timing", async () => {
  const requestOnly = JSON.stringify([
    { ...request, excerpt: canary + "é".repeat(limits.messageBytes / 2) },
  ]);
  const output = await run((_, source) =>
    Effect.succeed(source === "traces" ? requestOnly : "[]"),
  );
  expect(output).toMatchObject({
    capture: "partial",
    omissions: { oversizedExcerpts: 1 },
    firstFailure: {
      source: "traces",
      signal: { status: 200, durationMs: 42, signature: "oversized" },
    },
  });
  expect(JSON.stringify(output)).not.toContain(canary);
});

test("invalid pins never reach a reader", async () => {
  const calls: string[] = [];
  const result = await run(
    (_, source) => {
      calls.push(source);
      return Effect.succeed("[]");
    },
    { ...target, scope: { ...scope, projectId: "" } },
  );
  expect(calls).toEqual([]);
  expect(result).toMatchObject({
    ...boundary,
    capture: "rejected",
    reason: "malformed",
  });
});

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"PeakCpuMillicores", typeof Peak.Type.cpuMillicores>,
  Has<"PeakMemoryMiB", typeof Peak.Type.memoryMiB>,
  Has<"TraceDurationMs", typeof TraceDuration.Type>,
];

test("peak units and durations round-trip with checked integer bounds", () => {
  const peak = { cpuMillicores: 123, memoryMiB: 512 };
  expect(Schema.encodeSync(Peak)(Schema.decodeSync(Peak)(peak))).toEqual(peak);
  expect(
    Schema.encodeSync(TraceDuration)(Schema.decodeSync(TraceDuration)(0)),
  ).toBe(0);
  expect(
    Option.isNone(Schema.decodeOption(Peak)({ ...peak, memoryMiB: -1 })),
  ).toBe(true);
  expect(Option.isNone(Schema.decodeOption(TraceDuration)(1.5))).toBe(true);
});

test("an expected 404 does not displace a later termination and configuration evidence", async () => {
  for (const outcome of ["success", "failure"]) {
    const traces = [{ ...request, at: now - 600000, status: 404, outcome }];
    const result = await run((_, source) =>
      Effect.succeed(
        JSON.stringify(source === "traces" ? traces : evidence[source]),
      ),
    );
    expect(result).toMatchObject({
      capture: "complete",
      firstFailure: {
        source: outcome === "success" ? "terminations" : "traces",
      },
      possibleCauses:
        outcome === "success"
          ? ["configuration-change", "memory-exhaustion"]
          : [],
    });
  }
});
test("an interrupted source does not discard a sibling memory error", async () => {
  const result = await run((_, source) =>
    source === "events"
      ? Effect.interrupt
      : Effect.succeed(
          JSON.stringify(
            source === "workerErrors"
              ? [{ ...point, category: "memory-limit" }]
              : [],
          ),
        ),
  );
  expect(result).toMatchObject({
    capture: "partial",
    firstFailure: { source: "workerErrors" },
    unavailableSources: [{ source: "events", reason: "unavailable" }],
    possibleCauses: ["memory-exhaustion"],
  });
});

test("the detail cap preserves configuration and memory evidence during a crash loop", async () => {
  for (const delay of [0, 1]) {
    const input = {
      ...evidence,
      currentLog: [],
      previousLog: [],
      terminations: [],
      events: Array.from({ length: 10 }, (_, exitCode) => ({
        ...point,
        reason: "Error",
        exitCode,
      })),
      workerErrors: [{ ...point, category: "memory-limit" }],
      traces: Array.from({ length: 18 }, (_, durationMs) => ({
        ...point,
        at: point.at + delay,
        span: "handler",
        durationMs,
        outcome: "failure",
      })),
    };
    const result = await run((_, source) =>
      Effect.succeed(JSON.stringify(input[source])),
    );
    expect(result).toMatchObject({
      capture: "partial",
      possibleCauses: ["configuration-change", "memory-exhaustion"],
      unavailableSources: [],
      omittedObservations: 9,
    });
    if (result.capture === "rejected")
      throw new Error("expected a bounded snapshot");
    expect(result.observations).toHaveLength(limits.observations);
    const sources = result.observations.map((row) => row.source);
    for (const name of [
      "workerErrors",
      "configuration",
      "routes",
      "events",
    ] as const)
      expect(sources).toContain(name);
  }
});

test("route probes treat 404 as failure even on reported success and retain a failed dependency span", async () => {
  const output = await run((_, source) => {
    if (source === "routes")
      return Effect.succeed(
        JSON.stringify([
          {
            ...point,
            at: now - 30,
            route: "candidate",
            status: 404,
            outcome: "success",
          },
          evidence.routes[1],
        ]),
      );
    if (source === "traces")
      return Effect.succeed(
        JSON.stringify([
          { ...point, span: "dependency", outcome: "failure", durationMs: 42 },
        ]),
      );
    return Effect.succeed("[]");
  });
  expect(output).toMatchObject({
    capture: "complete",
    firstFailure: { source: "routes", signal: { status: 404 } },
  });
  if (output.capture === "rejected") throw new Error("expected trace");
  expect(
    output.observations.find((row) => row.source === "traces"),
  ).toMatchObject({
    assessment: "failure",
    signal: { span: "dependency", durationMs: 42 },
  });
});
