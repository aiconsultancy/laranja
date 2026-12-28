import { expect, test } from "bun:test";
import process from "node:process";

import { spawnSync } from "bun";
import { type Brand, Effect, Option, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  capture,
  limits,
  Release,
  Scope,
} from "../tools/diagnostic-snapshot.ts";

const canary = "CANARY-7f3a";
const capturedAt = 1_800_000_000_000;
const ago = (ms: number) => capturedAt - ms;
const utf8 = new TextEncoder();
const scope = {
  organizationId: "synthetic-studio",
  projectId: "synthetic-shop",
  serviceId: "storefront",
  environment: "production",
  operation: "deploy-r42",
} satisfies typeof Scope.Encoded;
// R42 and R41 are fixture names for these exact immutable releases.
const candidate = { generation: 42, artifactDigest: "a".repeat(64) };
const serving = { generation: 41, artifactDigest: "b".repeat(64) };
const captured = (records: ReadonlyArray<unknown>) => ({
  state: "captured",
  startedAt: ago(2_000),
  completedAt: capturedAt,
  records,
});
const record = (at: number) => ({ scope, release: candidate, at });
const candidateRoute = {
  ...record(ago(50_000)),
  route: "candidate",
  status: 503,
  outcome: "unknown",
};
const servingRoute = {
  ...record(ago(49_000)),
  release: serving,
  route: "serving",
  status: 200,
  outcome: "success",
};
const backOff = (ms: number) => ({
  ...record(ago(ms)),
  reason: "BackOff",
  exitCode: null,
});
const envelope = { scope, candidate, serving, capturedAt };
const withSources = (sources: Readonly<Record<string, unknown>>) => ({
  ...envelope,
  sources,
});

/** Reproducible CLI input, including canaries in data that must be omitted. */
const fixture = {
  ...withSources({
    routes: captured([
      {
        ...candidateRoute,
        headers: { "set-cookie": canary },
        url: `https://shop.invalid/cart?session=${canary}`,
      },
      servingRoute,
    ]),
    currentLog: captured([
      {
        ...record(ago(40_000)),
        level: "error",
        message: `connect ECONNREFUSED password=${canary}`,
      },
      `truncated record ${canary}`,
    ]),
    previousLog: captured([
      {
        ...record(ago(60_000)),
        level: "error",
        message: `fatal: out of memory near ${canary}`,
      },
    ]),
    events: captured([
      {
        ...record(ago(59_000)),
        reason: "OOMKilled",
        exitCode: 137,
        nested: { deep: [{ [canary]: canary }] },
      },
      backOff(15_000),
      backOff(45_000),
      backOff(30_000),
    ]),
    configuration: captured([
      {
        ...record(ago(70_000)),
        key: "memoryLimitMiB",
        before: 512,
        after: 128,
      },
      {
        ...record(ago(70_000)),
        key: "DATABASE_URL",
        before: null,
        after: canary,
      },
    ]),
  }),
  request: { headers: { authorization: `Bearer ${canary}` } },
};

const boundary = {
  customerImpact: "unknown",
  containment: "independent-of-capture",
  recoveryDecision: "not-made",
};
const inspectText = (text: string) =>
  Effect.runPromise(capture(new Blob([text]).stream()));
const inspect = (document: unknown) => inspectText(JSON.stringify(document));

const execute = (body: Uint8Array) => {
  const child = spawnSync(
    [process.execPath, `${import.meta.dir}/../tools/diagnostic-snapshot.ts`],
    { stdin: body, stdout: "pipe", stderr: "pipe", timeout: 10_000 },
  );
  return {
    exitCode: child.exitCode,
    stdout: child.stdout.toString(),
    stderr: child.stderr.toString(),
  };
};

/** Pad to an exact UTF-8 byte limit. Each é uses two bytes. */
function padded(extra: number) {
  const empty = utf8.encode(JSON.stringify({ ...fixture, note: "" }));
  const room = limits.inputBytes - empty.byteLength;
  const note =
    "é".repeat(Math.floor(room / 2)) + "x".repeat((room % 2) + extra);
  return JSON.stringify({ ...fixture, note });
}

test("the CLI preserves first failure, each route, repetitions and hypotheses", () => {
  const { exitCode, stdout, stderr } = execute(
    utf8.encode(JSON.stringify(fixture)),
  );
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(stdout).not.toContain(canary);
  expect(stdout.trimEnd().split("\n")).toHaveLength(1);
  const output: unknown = JSON.parse(stdout);
  expect(output).toMatchObject({
    ...envelope,
    capture: "partial",
    firstFailure: {
      source: "previousLog",
      release: candidate,
      signal: { kind: "log", signature: "out-of-memory" },
      firstAt: ago(60_000),
    },
    observations: [
      {
        source: "routes",
        release: candidate,
        signal: { route: "candidate", status: 503 },
        assessment: "failure",
      },
      {
        source: "routes",
        release: serving,
        signal: { route: "serving", status: 200 },
        assessment: "inconclusive",
      },
      { source: "previousLog", signal: { signature: "out-of-memory" } },
      { source: "events", signal: { reason: "OOMKilled", exitCode: 137 } },
      {
        source: "events",
        signal: { reason: "BackOff" },
        firstAt: ago(45_000),
        lastAt: ago(15_000),
        count: 3,
      },
      { source: "currentLog", signal: { signature: "connection-refused" } },
      {
        source: "configuration",
        signal: { key: "memoryLimitMiB", before: 512, after: 128 },
      },
    ],
    possibleCauses: ["configuration-change", "memory-exhaustion"],
    unavailableSources: [],
    omissions: { malformed: 2 },
    ...boundary,
  });
});

const rejections = [
  {
    name: "invalid JSON",
    body: utf8.encode(`{"token":"${canary}"`),
    reason: "malformed",
  },
  {
    name: "invalid UTF-8",
    body: new Uint8Array([...utf8.encode(`"${canary}`), 0xff, 0x22]),
    reason: "malformed",
  },
  {
    name: "an unsafe release identifier",
    body: utf8.encode(
      JSON.stringify({
        ...fixture,
        candidate: { ...candidate, artifactDigest: canary },
      }),
    ),
    reason: "malformed",
  },
  {
    name: "one byte over the input limit",
    body: utf8.encode(padded(1)),
    reason: "too-large",
  },
];

for (const { name, body, reason } of rejections) {
  test(`the CLI rejects ${name} without echoing input`, () => {
    const { exitCode, stdout, stderr } = execute(body);
    expect(stderr).toBe("");
    expect(stdout).not.toContain(canary);
    expect(exitCode).toBe(1);
    const output: unknown = JSON.parse(stdout);
    expect(output).toEqual({
      version: 1,
      capture: "rejected",
      reason,
      ...boundary,
      limits,
    });
  });
}

test("input exactly at the UTF-8 byte limit is accepted", async () => {
  const text = padded(0);
  expect(utf8.encode(text).byteLength).toBe(limits.inputBytes);
  expect(text.length).toBeLessThan(limits.inputBytes);
  expect(await inspectText(text)).toMatchObject({
    capture: "partial",
    ...envelope,
  });
});

test("oversized input stops reading before the stream ends", async () => {
  const seen = { pulls: 0, cancelled: false };
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      seen.pulls += 1;
      controller.enqueue(new Uint8Array(limits.inputBytes / 4));
    },
    cancel() {
      seen.cancelled = true;
    },
  });
  const result = await Effect.runPromise(capture(stream));
  expect(result).toMatchObject({ capture: "rejected", reason: "too-large" });
  expect(seen.cancelled).toBe(true);
  expect(seen.pulls).toBeLessThanOrEqual(6);
  expect(stream.locked).toBe(false);
});

test("stalled stdin reaches its deadline even if cancellation stalls", async () => {
  const stream = new ReadableStream<Uint8Array>({
    cancel: () => new Promise<never>(() => undefined),
  });
  const [output] = await Effect.runPromise(
    Effect.all([capture(stream), TestClock.adjust(limits.stdinMs)], {
      concurrency: "unbounded",
    }).pipe(Effect.provide(TestClock.layer())),
  );
  expect(output).toMatchObject({
    capture: "rejected",
    reason: "timed-out",
    ...boundary,
  });
  expect(stream.locked).toBe(false);
});

test("HTTP 200 carrying typed failure remains failure", async () => {
  expect(
    await inspect(
      withSources({
        routes: captured([
          { ...candidateRoute, status: 200, outcome: "failure" },
          servingRoute,
        ]),
      }),
    ),
  ).toMatchObject({
    firstFailure: {
      release: candidate,
      signal: { status: 200, outcome: "failure" },
    },
    observations: [{ assessment: "failure" }, { assessment: "inconclusive" }],
    ...boundary,
  });
});

test("only records matching the operation, tenant, service and expected release can contribute", async () => {
  const foreign = [
    { ...scope, organizationId: canary },
    { ...scope, projectId: canary },
    { ...scope, serviceId: canary.toLowerCase() },
    { ...scope, environment: "preview" },
    { ...scope, operation: "rollback-r42" },
  ].map((foreignScope) => ({ ...backOff(400), scope: foreignScope }));
  const output = await inspect(
    withSources({
      routes: captured([
        { ...candidateRoute, release: serving },
        { ...servingRoute, release: candidate },
      ]),
      events: captured([
        ...foreign,
        { ...backOff(500), release: serving },
        {
          ...backOff(500),
          release: { ...candidate, artifactDigest: serving.artifactDigest },
        },
        backOff(100),
        backOff(200),
      ]),
    }),
  );
  expect(output).toMatchObject({
    capture: "partial",
    firstFailure: {
      release: candidate,
      firstAt: ago(200),
      lastAt: ago(100),
      count: 2,
    },
    observations: [{ source: "events", count: 2 }],
    omissions: { scopeMismatch: 9, malformed: 0 },
    missingRoutes: ["candidate", "serving"],
  });
  expect(JSON.stringify(output).toLowerCase()).not.toContain(
    canary.toLowerCase(),
  );
});

test("a complete capture can report a serving failure independently of the candidate", async () => {
  const output = await inspect(
    withSources({
      routes: captured([
        { ...candidateRoute, status: 200, outcome: "success" },
        { ...servingRoute, status: 500, outcome: "unknown" },
      ]),
      currentLog: captured([]),
      previousLog: captured([]),
      events: captured([]),
      configuration: captured([
        {
          ...record(ago(70_000)),
          key: "memoryLimitMiB",
          before: 512,
          after: 128,
        },
      ]),
    }),
  );
  expect(output).toMatchObject({
    capture: "complete",
    firstFailure: null,
    observations: [
      { release: candidate, assessment: "inconclusive" },
      { release: serving, assessment: "failure" },
      { source: "configuration" },
    ],
    possibleCauses: [],
    ...boundary,
  });
});

test("a failed serving probe cannot attribute a failure to a candidate sharing its release", async () => {
  const output = await inspect({
    ...withSources({
      routes: captured([
        { ...candidateRoute, status: 200, outcome: "success" },
        {
          ...servingRoute,
          release: candidate,
          status: 500,
          outcome: "unknown",
        },
      ]),
    }),
    serving: candidate,
  });
  expect(output).toMatchObject({
    firstFailure: null,
    observations: [
      {
        release: candidate,
        signal: { route: "candidate" },
        assessment: "inconclusive",
      },
      {
        release: candidate,
        signal: { route: "serving" },
        assessment: "failure",
      },
    ],
  });
});

test("an earlier failed serving probe cannot displace the candidate's first failure", async () => {
  const output = await inspect({
    ...withSources({
      routes: captured([
        {
          ...servingRoute,
          at: ago(51_000),
          release: candidate,
          status: 500,
          outcome: "unknown",
        },
        candidateRoute,
      ]),
    }),
    serving: candidate,
  });
  expect(output).toMatchObject({
    firstFailure: {
      release: candidate,
      signal: { route: "candidate", status: 503 },
      firstAt: candidateRoute.at,
    },
  });
});

test("unreachable routes carry no HTTP status and accept serving:null", async () => {
  const input = withSources({
    routes: captured([
      { ...candidateRoute, status: null, outcome: "unreachable" },
      { ...candidateRoute, status: 200, outcome: "unreachable" },
      { ...candidateRoute, status: null, outcome: "success" },
    ]),
  });
  const output = await inspect({ ...input, serving: null });
  expect(output).toEqual(await inspect({ ...input, serving: undefined }));
  const firstFailure = {
    assessment: "failure",
    signal: { route: "candidate", status: null, outcome: "unreachable" },
  };
  expect(output).toMatchObject({
    serving: null,
    firstFailure,
    observations: [firstFailure],
    routeHistory: {
      candidate: { lastReliable: null, count: 1 },
      serving: null,
    },
    missingRoutes: [],
    omissions: { malformed: 2 },
    ...boundary,
  });
});

test("shared release pins require an explicit role for workload evidence", async () => {
  const output = await inspect({
    ...withSources({
      currentLog: captured([
        {
          ...record(ago(4_000)),
          level: "fatal",
          message: "out of memory",
          role: "serving",
        },
        {
          ...record(ago(1_000)),
          level: "fatal",
          message: "ECONNREFUSED",
          role: "candidate",
        },
      ]),
      events: captured([
        backOff(5_000),
        {
          ...record(ago(3_000)),
          reason: "Evicted",
          exitCode: null,
          role: "candidate",
        },
      ]),
    }),
    serving: candidate,
  });
  expect(output).toMatchObject({
    firstFailure: {
      source: "events",
      signal: { reason: "Evicted" },
      firstAt: ago(3_000),
    },
    observations: [
      {
        role: "candidate",
        signal: { reason: "Evicted" },
        assessment: "failure",
      },
      {
        role: "serving",
        signal: { level: "fatal", signature: "out-of-memory" },
        assessment: "failure",
      },
      { role: "candidate", signal: { level: "fatal" }, assessment: "failure" },
    ],
    possibleCauses: [],
    omissions: { ambiguousRole: 1 },
  });
});

test("a fatal candidate log can establish first failure and suggest its classified cause", async () => {
  const output = await inspect(
    withSources({
      currentLog: captured([
        { ...record(ago(2_000)), level: "fatal", message: "ECONNREFUSED" },
      ]),
    }),
  );
  expect(output).toMatchObject({
    firstFailure: { source: "currentLog", signal: { level: "fatal" } },
    possibleCauses: ["dependency-unreachable"],
  });
});

test("equal observation timestamps give stable output when records are reordered", async () => {
  const repeated = backOff(1_000);
  const oom = { ...repeated, reason: "OOMKilled", exitCode: 137 };
  const measure = (events: ReadonlyArray<unknown>) =>
    inspect(withSources({ events: captured(events) }));
  expect(await measure([repeated, oom])).toEqual(
    await measure([oom, repeated]),
  );
});

test("old records and records later than their collection are omitted", async () => {
  const output = await inspect(
    withSources({
      events: {
        ...captured([
          backOff(limits.ageMs),
          backOff(limits.ageMs + 1),
          backOff(1),
        ]),
        completedAt: ago(2),
      },
    }),
  );
  expect(output).toMatchObject({
    capture: "partial",
    observations: [{ firstAt: ago(limits.ageMs), count: 1 }],
    omissions: { outsideWindow: 2 },
  });
});

test("malformed, unavailable, late and pending sources stay distinct", async () => {
  const output = await inspect(
    withSources({
      routes: { state: canary },
      currentLog: { state: "unavailable", error: canary },
      previousLog: { state: "pending", startedAt: ago(limits.sourceMs) },
      events: {
        ...captured([backOff(5_000)]),
        startedAt: ago(limits.sourceMs + 1),
      },
      configuration: { state: "pending", startedAt: ago(limits.sourceMs - 1) },
    }),
  );
  expect(JSON.stringify(output)).not.toContain(canary);
  expect(output).toMatchObject({
    capture: "partial",
    firstFailure: null,
    observations: [],
    possibleCauses: [],
    unavailableSources: [
      { source: "routes", reason: "malformed" },
      { source: "currentLog", reason: "unavailable" },
      { source: "previousLog", reason: "timed-out" },
      { source: "events", reason: "timed-out" },
      { source: "configuration", reason: "pending" },
    ],
    ...boundary,
  });
});

test("log classification has a UTF-8 byte limit", async () => {
  const line = (ms: number, characters: number) => ({
    ...record(ago(ms)),
    level: "info",
    message: "é".repeat(characters),
  });
  expect(
    await inspect(
      withSources({
        currentLog: captured([
          line(2_000, limits.messageBytes / 2),
          line(1_000, limits.messageBytes / 2 + 1),
        ]),
      }),
    ),
  ).toMatchObject({
    observations: [
      { signal: { signature: "unclassified" } },
      { signal: { signature: "oversized" } },
    ],
    omissions: { oversizedLogs: 1 },
  });
});

test("route history keeps the last reliable sample through inconclusive probes on a shared release", async () => {
  const failed = { at: ago(400), status: 200, outcome: "failure" };
  const lost = { at: ago(100), status: null, outcome: "unreachable" };
  const passed = { at: ago(500), status: 200, outcome: "success" };
  const routes = [
    { ...candidateRoute, ...lost },
    { ...candidateRoute, ...failed, body: canary },
    { ...servingRoute, release: candidate, ...passed },
    { ...candidateRoute, at: ago(300), status: 200, outcome: "unknown" },
    { ...candidateRoute, at: ago(200), status: 302, outcome: "success" },
    { ...candidateRoute, at: ago(10), release: serving },
    { ...candidateRoute, at: ago(20), scope: { ...scope, operation: "other" } },
    { ...candidateRoute, at: ago(limits.ageMs + 1) },
    { ...candidateRoute, at: ago(30), status: 700 },
  ];
  const output = await inspect({
    ...withSources({ routes: captured(routes) }),
    serving: candidate,
  });
  expect(output).toMatchObject({
    routeHistory: {
      candidate: {
        first: failed,
        latest: lost,
        lastReliable: failed,
        count: 4,
      },
      serving: {
        first: passed,
        latest: passed,
        lastReliable: passed,
        count: 1,
      },
    },
    omissions: { malformed: 1, outsideWindow: 1, scopeMismatch: 2 },
    ...boundary,
  });
  expect(JSON.stringify(output)).not.toContain(canary);
});

test("contradictory samples at the same time cannot replace earlier evidence", async () => {
  const earlier = { at: ago(900), status: 503, outcome: "success" };
  const at = ago(100);
  const routes = [
    { ...candidateRoute, ...earlier },
    { ...candidateRoute, at, status: 200, outcome: "success" },
    { ...candidateRoute, at },
    { ...candidateRoute, at },
  ];
  const measure = (records: ReadonlyArray<unknown>) =>
    inspect(withSources({ routes: captured(records) }));
  const result = await measure(routes);
  expect(result).toEqual(await measure(routes.toReversed()));
  expect(result).toMatchObject({
    routeHistory: {
      candidate: {
        first: earlier,
        latest: { at, outcome: "conflicting" },
        lastReliable: earlier,
        count: 4,
      },
      serving: { first: null, latest: null, lastReliable: null, count: 0 },
    },
    missingRoutes: ["serving"],
    ...boundary,
  });
});

test("the cap preserves both routes and the first failure", () => {
  const wide = {
    ...scope,
    organizationId: "o".repeat(128),
    projectId: "p".repeat(128),
    operation: "q".repeat(63),
    serviceId: "s".repeat(32),
  };
  const routeSpam = Array.from(
    { length: limits.observations + 6 },
    (_, index) => ({
      ...servingRoute,
      at: ago(70_000),
      scope: wide,
      status: 500 + index,
    }),
  );
  const lastReliable = { at: ago(40_000), status: 200, outcome: "success" };
  const latest = { at: ago(10_000), status: null, outcome: "unreachable" };
  const input = {
    ...envelope,
    scope: wide,
    sources: {
      routes: captured([
        ...routeSpam,
        { ...candidateRoute, scope: wide },
        { ...servingRoute, scope: wide, ...lastReliable },
        { ...servingRoute, scope: wide, ...latest },
      ]),
      events: captured([{ ...backOff(60_000), scope: wide }]),
      configuration: captured([
        {
          ...record(ago(80_000)),
          scope: wide,
          key: "replicas",
          before: 1,
          after: 2,
        },
      ]),
    },
  };
  const { exitCode, stdout, stderr } = execute(
    utf8.encode(JSON.stringify(input)),
  );
  expect(exitCode).toBe(0);
  expect(stderr).toBe("");
  expect(utf8.encode(stdout).byteLength).toBeLessThanOrEqual(
    limits.outputBytes,
  );
  const output: unknown = JSON.parse(stdout);
  expect(output).toMatchObject({
    scope: wide,
    capture: "partial",
    firstFailure: { source: "events", count: 1 },
    missingRoutes: [],
    omittedObservations: 11,
    routeHistory: {
      serving: { latest, lastReliable, count: routeSpam.length + 2 },
    },
    possibleCauses: ["configuration-change"],
  });
  for (const { at } of [latest, lastReliable]) {
    expect(output).not.toHaveProperty(
      "observations",
      expect.arrayContaining([expect.objectContaining({ lastAt: at })]),
    );
  }
  expect(output).toHaveProperty(
    "observations",
    expect.arrayContaining([
      expect.objectContaining({ source: "routes", release: candidate }),
      expect.objectContaining({ source: "routes", release: serving }),
      expect.objectContaining({ source: "events", release: candidate }),
      expect.objectContaining({ source: "configuration", release: candidate }),
    ]),
  );
});

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type Contract = [
  Has<"OrganizationId", typeof Scope.Type.organizationId>,
  Has<"ProjectId", typeof Scope.Type.projectId>,
  Has<"DiagnosticServiceId", typeof Scope.Type.serviceId>,
  Has<"EnvironmentOperation", typeof Scope.Type.operation>,
  Has<"ReleaseGeneration", typeof Release.Type.generation>,
  Has<"ArtifactDigest", typeof Release.Type.artifactDigest>,
];

test("scope and release round-trip with the repository's brands", () => {
  const decodedScope = Schema.decodeSync(Scope)(scope);
  const decodedRelease = Schema.decodeSync(Release)(candidate);
  expect(Schema.encodeSync(Scope)(decodedScope)).toEqual(scope);
  expect(Schema.encodeSync(Release)(decodedRelease)).toEqual(candidate);
  const decodeRelease = Schema.decodeUnknownOption(Release);
  expect(Option.isNone(decodeRelease("R42"))).toBe(true);
  expect(Option.isNone(decodeRelease({ ...candidate, generation: 0 }))).toBe(
    true,
  );
});
