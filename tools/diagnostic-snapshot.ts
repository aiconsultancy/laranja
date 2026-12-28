import process from "node:process";

/** Offline first-failure evidence. Run with `bun tools/diagnostic-snapshot.ts < input.json`. */
import { stdin, stdout, write } from "bun";
import { Effect, Option, Schema } from "effect";

import { EnvironmentInput } from "../src/hosts/environment-contract.ts";
import { ChangeScope } from "../src/preview-plan/index.ts";
import { Generation, Receipt } from "../src/release/index.ts";

export const limits = {
  inputBytes: 65_536,
  outputBytes: 16_384,
  messageBytes: 2_048,
  observations: 24,
  ageMs: 900_000,
  sourceMs: 10_000,
  stdinMs: 5_000,
} as const;

const ServiceId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/),
).pipe(Schema.brand("DiagnosticServiceId"));

export const Scope = Schema.Struct({
  ...ChangeScope.fields,
  serviceId: ServiceId,
  environment: Schema.Literals(["production", "staging", "preview"]),
  operation: EnvironmentInput.fields.operation,
});
export const Release = Schema.Struct({
  generation: Generation.check(Schema.isGreaterThan(0)),
  artifactDigest: Receipt.fields.artifactDigest,
});
export const Timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("DiagnosticTimestamp"));
const sourceNames = [
  "routes",
  "currentLog",
  "previousLog",
  "events",
  "configuration",
] as const;
const additionalSources = [
  "terminations",
  "peaks",
  "workerErrors",
  "traces",
] as const;
export const collectionSources = [
  ...sourceNames,
  ...additionalSources,
] as const;
type SourceName = (typeof collectionSources)[number];

const Envelope = Schema.Struct({
  scope: Scope,
  candidate: Release,
  serving: Release.pipe(Schema.NullOr, Schema.optionalKey),
  capturedAt: Timestamp,
  sources: Schema.Record(Schema.String, Schema.Unknown),
});
const Source = Schema.Union([
  Schema.Struct({
    state: Schema.Literal("captured"),
    startedAt: Timestamp,
    completedAt: Timestamp,
    records: Schema.Array(Schema.Unknown),
  }),
  Schema.Struct({ state: Schema.Literal("pending"), startedAt: Timestamp }),
  Schema.Struct({
    state: Schema.Literals([
      "unavailable",
      "too-large",
      "timed-out",
      "malformed",
    ]),
  }),
]);
const recordFields = { scope: Scope, release: Release, at: Timestamp };
const Role = Schema.Literals(["candidate", "serving"]);
const workloadFields = { ...recordFields, role: Schema.optionalKey(Role) };
const LogLevel = Schema.Literals(["info", "warn", "error", "fatal"]);
const setting = Schema.NullOr(
  Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 1_000_000 })),
);
const exitCode = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 255 }),
);
const status = Schema.Int.check(
  Schema.isBetween({ minimum: 100, maximum: 599 }),
);
const measured = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 1_000_000_000 }),
);
export const Peak = Schema.Struct({
  cpuMillicores: measured.pipe(Schema.brand("PeakCpuMillicores")),
  memoryMiB: measured.pipe(Schema.brand("PeakMemoryMiB")),
});
export const TraceDuration = measured.pipe(Schema.brand("TraceDurationMs"));
const traceFields = {
  ...workloadFields,
  durationMs: TraceDuration,
  outcome: Schema.Literals(["success", "failure"]),
};
const RecordSchema = Schema.Union([
  Schema.Struct({
    source: Schema.Literal("routes"),
    record: Schema.Struct({
      ...recordFields,
      route: Role,
      status: Schema.NullOr(status),
      outcome: Schema.Literals([
        "success",
        "failure",
        "unknown",
        "unreachable",
      ]),
    }).check(
      Schema.makeFilter(
        ({ status, outcome }) =>
          (status === null) === (outcome === "unreachable"),
      ),
    ),
  }),
  Schema.Struct({
    source: Schema.Literals(["currentLog", "previousLog"]),
    record: Schema.Struct({
      ...workloadFields,
      level: LogLevel,
      message: Schema.String,
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("events"),
    record: Schema.Struct({
      ...workloadFields,
      reason: Schema.Literals(["OOMKilled", "Error", "BackOff", "Evicted"]),
      exitCode: Schema.NullOr(exitCode),
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("configuration"),
    record: Schema.Struct({
      ...workloadFields,
      key: Schema.Literals(["memoryLimitMiB", "replicas", "maxConcurrency"]),
      before: setting,
      after: setting,
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("terminations"),
    record: Schema.Struct({
      ...workloadFields,
      reason: Schema.Literals(["OOMKilled", "Error", "Evicted", "Completed"]),
      exitCode,
      restarts: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("peaks"),
    record: Schema.Struct({ ...workloadFields, ...Peak.fields }),
  }),
  Schema.Struct({
    source: Schema.Literal("workerErrors"),
    record: Schema.Struct({
      ...workloadFields,
      category: Schema.Literals([
        "exception",
        "cpu-limit",
        "memory-limit",
        "timeout",
      ]),
    }),
  }),
  Schema.Struct({
    source: Schema.Literal("traces"),
    record: Schema.Union([
      Schema.Struct({
        ...traceFields,
        span: Schema.Literals(["startup", "dependency", "handler"]),
      }),
      Schema.Struct({
        ...traceFields,
        span: Schema.Literal("http"),
        status,
        excerpt: Schema.String,
      }),
    ]),
  }),
]);

const decodeEnvelope = Schema.decodeUnknownOption(Envelope);
const decodeSource = Schema.decodeUnknownOption(Source);
const decodeRecord = Schema.decodeUnknownOption(RecordSchema);
const Json = Schema.fromJsonString(Schema.Unknown);
const decodeJson = Schema.decodeUnknownOption(Json);
const encodeJson = Schema.encodeEffect(Json);
const decodeUtf8 = Option.liftThrowable((bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes),
);
const sameScope = Schema.toEquivalence(Scope);
const sameRelease = Schema.toEquivalence(Release);
const encoder = new TextEncoder();

type Rejection = "malformed" | "timed-out" | "too-large" | "unreadable";
type Gap =
  | "malformed"
  | "missing"
  | "pending"
  | "timed-out"
  | "unavailable"
  | "too-large"
  | "outside-window";

const boundary = {
  customerImpact: "unknown",
  containment: "independent-of-capture",
  recoveryDecision: "not-made",
} as const;

export const rejection = (reason: Rejection) =>
  ({
    version: 1,
    capture: "rejected",
    reason,
    ...boundary,
    limits,
  }) as const;

function sourceAt(value: unknown, capturedAt: number) {
  if (value === undefined) return "missing";
  const decoded = decodeSource(value);
  if (Option.isNone(decoded)) return "malformed";
  const source = decoded.value;
  if (source.state !== "pending" && source.state !== "captured")
    return source.state;
  if (source.startedAt > capturedAt) return "malformed";
  if (source.state === "pending") {
    return capturedAt - source.startedAt >= limits.sourceMs
      ? "timed-out"
      : "pending";
  }
  if (
    source.completedAt < source.startedAt ||
    source.completedAt > capturedAt
  ) {
    return "malformed";
  }
  if (source.completedAt - source.startedAt > limits.sourceMs)
    return "timed-out";
  return capturedAt - source.completedAt > limits.ageMs
    ? "outside-window"
    : source;
}

/** Fixed signatures replace log text. Raw text and all unmodelled fields are omitted. */
function classify(message: string) {
  if (encoder.encode(message).byteLength > limits.messageBytes)
    return "oversized";
  if (/\bout of memory\b/i.test(message)) return "out-of-memory";
  if (/\bECONNREFUSED\b/.test(message)) return "connection-refused";
  return "unclassified";
}

const failedLog = (level: typeof LogLevel.Type) =>
  level === "error" || level === "fatal";

function project(entry: typeof RecordSchema.Type) {
  switch (entry.source) {
    case "routes": {
      const { route, status, outcome } = entry.record;
      return {
        signal: { kind: "route", route, status, outcome },
        failed: status === null || status >= 400 || outcome === "failure",
      } as const;
    }
    case "currentLog":
    case "previousLog": {
      const { level, message } = entry.record;
      return {
        signal: { kind: "log", level, signature: classify(message) },
        failed: failedLog(level),
      } as const;
    }
    case "events": {
      const { reason, exitCode } = entry.record;
      return {
        signal: { kind: "event", reason, exitCode },
        failed: true,
      } as const;
    }
    case "terminations": {
      const { reason, exitCode, restarts } = entry.record;
      return {
        signal: { kind: "termination", reason, exitCode, restarts },
        failed: reason !== "Completed" || exitCode !== 0,
      } as const;
    }
    case "peaks": {
      const { cpuMillicores, memoryMiB } = entry.record;
      return {
        signal: { kind: "peak", cpuMillicores, memoryMiB },
        failed: false,
      } as const;
    }
    case "workerErrors": {
      const { category } = entry.record;
      return {
        signal: { kind: "worker-error", category },
        failed: true,
      } as const;
    }
    case "traces": {
      const { span, durationMs, outcome } = entry.record;
      const failed = outcome === "failure";
      if (span !== "http")
        return {
          signal: { kind: "trace", span, durationMs, outcome },
          failed,
        } as const;
      const { status, excerpt } = entry.record;
      return {
        signal: {
          kind: "trace",
          span,
          durationMs,
          outcome,
          status,
          signature: classify(excerpt),
        },
        failed: failed || status >= 500,
      } as const;
    }
    case "configuration": {
      const { key, before, after } = entry.record;
      return {
        signal: { kind: "configuration", key, before, after },
        failed: false,
      } as const;
    }
  }
}

type Signal = ReturnType<typeof project>["signal"];
type RouteSample = Pick<
  Extract<Signal, { kind: "route" }>,
  "status" | "outcome"
> & {
  readonly at: typeof Timestamp.Type;
};
type RouteReading =
  | RouteSample
  | { readonly at: typeof Timestamp.Type; readonly outcome: "conflicting" };

/** A definite HTTP error or a typed 2xx result is evidence about this route only. */
function reliableRoute(sample: RouteReading) {
  if (sample.outcome === "conflicting" || sample.status === null) return false;
  return (
    sample.status >= 400 ||
    (sample.status >= 200 &&
      sample.status < 300 &&
      sample.outcome !== "unknown")
  );
}

function summarizeRoute(samples: ReadonlyArray<RouteSample>) {
  const times = new Map<typeof Timestamp.Type, RouteReading>();
  for (const sample of samples) {
    const prior = times.get(sample.at);
    if (!prior) times.set(sample.at, sample);
    else if (prior.outcome !== sample.outcome || prior.status !== sample.status)
      times.set(sample.at, { at: sample.at, outcome: "conflicting" });
  }
  const ordered = [...times.values()].toSorted((a, b) => a.at - b.at);
  return {
    count: samples.length,
    first: ordered.at(0) ?? null,
    latest: ordered.at(-1) ?? null,
    lastReliable: ordered.findLast(reliableRoute) ?? null,
  };
}

interface Observation {
  readonly source: SourceName;
  readonly role: typeof Role.Type;
  readonly release: typeof Release.Type;
  readonly signal: Signal;
  readonly assessment: "failure" | "inconclusive";
  readonly firstAt: number;
  readonly lastAt: number;
  readonly count: number;
}

function possibleCause(signal: Signal) {
  switch (signal.kind) {
    case "configuration":
      if (signal.before !== signal.after) return "configuration-change";
      return;
    case "termination":
    case "event":
      if (signal.reason === "OOMKilled") return "memory-exhaustion";
      return;
    case "log":
      if (!failedLog(signal.level)) return;
      if (signal.signature === "out-of-memory") return "memory-exhaustion";
      if (signal.signature === "connection-refused")
        return "dependency-unreachable";
      return;
    case "worker-error":
      if (signal.category === "memory-limit") return "memory-exhaustion";
      return;
    case "peak":
    case "trace":
    case "route":
      return;
  }
}

/** Reduces one untrusted offline document to scoped, redacted observations. */
function summarize(document: unknown) {
  const decoded = decodeEnvelope(document);
  if (Option.isNone(decoded)) return rejection("malformed");
  const { scope, candidate, serving, capturedAt, sources } = decoded.value;
  const sharedRelease = serving && sameRelease(candidate, serving);
  const groups = new Map<string, Observation>();
  const samples: Record<typeof Role.Type, RouteSample[]> = {
    candidate: [],
    serving: [],
  };
  const unavailableSources: Array<{ source: SourceName; reason: Gap }> = [];
  const omissions = {
    malformed: 0,
    outsideWindow: 0,
    scopeMismatch: 0,
    ambiguousRole: 0,
    oversizedLogs: 0,
    oversizedExcerpts: 0,
  };

  // Older documents request only the original five sources.
  const requested = [
    ...sourceNames,
    ...additionalSources.filter((name) => Object.hasOwn(sources, name)),
  ];
  let routeStartedAt: typeof Timestamp.Type | null = null;
  for (const source of requested) {
    const opened = sourceAt(sources[source], capturedAt);
    if (typeof opened === "string") {
      unavailableSources.push({ source, reason: opened });
      continue;
    }
    if (source === "routes") routeStartedAt = opened.startedAt;
    for (const record of opened.records) {
      const parsed = decodeRecord({ source, record });
      if (Option.isNone(parsed)) {
        omissions.malformed += 1;
        continue;
      }
      const entry = parsed.value;
      const { scope: observedScope, release, at } = entry.record;
      const observedRole =
        entry.source === "routes" ? entry.record.route : entry.record.role;
      const expected = observedRole === "serving" ? serving : candidate;
      if (
        !expected ||
        !sameScope(scope, observedScope) ||
        !sameRelease(expected, release)
      ) {
        omissions.scopeMismatch += 1;
        continue;
      }
      if (at > opened.completedAt || capturedAt - at > limits.ageMs) {
        omissions.outsideWindow += 1;
        continue;
      }
      if (!observedRole && sharedRelease) {
        omissions.ambiguousRole += 1;
        continue;
      }
      const role = observedRole ?? "candidate";
      const { signal, failed } = project(entry);
      if (signal.kind === "route") {
        const { status, outcome } = signal;
        samples[role].push({ at, status, outcome });
      }
      if (signal.kind === "log" && signal.signature === "oversized") {
        omissions.oversizedLogs += 1;
      }
      if (
        signal.kind === "trace" &&
        signal.span === "http" &&
        signal.signature === "oversized"
      )
        omissions.oversizedExcerpts += 1;
      const key = JSON.stringify([source, role, signal]);
      const group = groups.get(key);
      groups.set(key, {
        source,
        role,
        release: expected,
        signal,
        assessment: failed ? "failure" : "inconclusive",
        firstAt: Math.min(at, group?.firstAt ?? at),
        lastAt: Math.max(at, group?.lastAt ?? at),
        count: (group?.count ?? 0) + 1,
      });
    }
  }

  const ordered = [...groups]
    .toSorted(([leftKey, left], [rightKey, right]) => {
      const byTime = left.firstAt - right.firstAt;
      if (byTime !== 0 || leftKey === rightKey) return byTime;
      return leftKey < rightKey ? -1 : 1;
    })
    .map(([, observation]) => observation);
  const failures = ordered.filter(({ assessment }) => assessment === "failure");
  const firstFailure = failures.find(({ role }) => role === "candidate");
  const routes = ordered.filter(({ signal }) => signal.kind === "route");
  const candidateRoute = routes.find(
    ({ signal }) => signal.kind === "route" && signal.route === "candidate",
  );
  const servingRoute = routes.find(
    ({ signal }) => signal.kind === "route" && signal.route === "serving",
  );
  const possibleCauses = new Map<
    NonNullable<ReturnType<typeof possibleCause>>,
    Observation
  >();
  if (firstFailure) {
    for (const evidence of ordered) {
      if (evidence.firstAt > firstFailure.firstAt) break;
      if (evidence.role !== "candidate") continue;
      const cause = possibleCause(evidence.signal);
      if (cause && !possibleCauses.has(cause))
        possibleCauses.set(cause, evidence);
    }
  }

  const priority = [
    candidateRoute,
    servingRoute,
    firstFailure,
    ...(ordered.length > limits.observations ? possibleCauses.values() : []),
    ...failures,
    ...ordered,
  ];
  const observations = [
    ...new Set(priority.filter((entry) => entry !== undefined)),
  ].slice(0, limits.observations);
  const missingRoutes = [
    ...(candidateRoute ? [] : ["candidate"]),
    ...(serving && !servingRoute ? ["serving"] : []),
  ];
  const omittedObservations = ordered.length - observations.length;
  const complete =
    unavailableSources.length === 0 &&
    missingRoutes.length === 0 &&
    omittedObservations === 0 &&
    Object.values(omissions).every((count) => count === 0);
  return {
    version: 1,
    capture: complete ? "complete" : "partial",
    scope,
    candidate,
    serving: serving ?? null,
    capturedAt,
    firstFailure: firstFailure ?? null,
    routeStartedAt,
    routeHistory: {
      candidate: summarizeRoute(samples.candidate),
      serving: serving ? summarizeRoute(samples.serving) : null,
    },
    observations,
    possibleCauses: [...possibleCauses.keys()],
    unavailableSources,
    missingRoutes,
    omissions,
    omittedObservations,
    ...boundary,
    limits,
  } as const;
}

/** Read one bounded document. Cancel the reader without waiting for the producer. */
const read = Effect.fn("DiagnosticSnapshot.read")(function* (
  stream: ReadableStream<Uint8Array>,
) {
  const reader = stream.getReader();
  const bytes = new Uint8Array(limits.inputBytes);
  let size = 0;
  return yield* Effect.gen(function* () {
    for (;;) {
      const next = yield* Effect.tryPromise({
        try: () => reader.read(),
        catch: (): Rejection => "unreadable",
      });
      if (next.done) return bytes.subarray(0, size);
      if (next.value.byteLength > bytes.byteLength - size) {
        return yield* Effect.fail<Rejection>("too-large");
      }
      bytes.set(next.value, size);
      size += next.value.byteLength;
    }
  }).pipe(
    Effect.timeoutOption(limits.stdinMs),
    Effect.ensuring(
      Effect.sync(() => {
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
    ),
  );
});

export const capture = Effect.fn("DiagnosticSnapshot.capture")(function* (
  stream: ReadableStream<Uint8Array>,
  format: "diagnostic" | "route-window" = "diagnostic",
) {
  const input = yield* read(stream).pipe(
    Effect.match({
      onFailure: (reason) => reason,
      onSuccess: (bytes) =>
        Option.getOrElse(bytes, (): Rejection => "timed-out"),
    }),
  );
  if (typeof input === "string") return rejection(input);
  const text = decodeUtf8(input);
  if (Option.isNone(text)) return rejection("malformed");
  const document = decodeJson(text.value);
  if (Option.isNone(document)) return rejection("malformed");
  if (format === "route-window") {
    // Match the exact compact encoding so duplicate keys cannot hide a failure.
    const compact = yield* encodeJson(document.value).pipe(Effect.option);
    if (
      Option.isNone(compact) ||
      (text.value !== compact.value && text.value !== compact.value + "\n")
    )
      return rejection("malformed");
    const envelope = decodeEnvelope(document.value);
    if (
      Option.isNone(envelope) ||
      Object.keys(envelope.value.sources).some((name) => name !== "routes")
    )
      return rejection("malformed");
  }
  return summarize(document.value);
});

const main = Effect.gen(function* () {
  const output = yield* capture(stdin.stream());
  const line = (yield* encodeJson(output)) + "\n";
  const overLimit = encoder.encode(line).byteLength > limits.outputBytes;
  const text = overLimit
    ? (yield* encodeJson(rejection("too-large"))) + "\n"
    : line;
  yield* Effect.promise(() => write(stdout, text));
  return overLimit || output.capture === "rejected" ? 1 : 0;
}).pipe(
  // Drop write failures at the process boundary without printing input.
  Effect.matchCause({ onFailure: () => 1, onSuccess: (code) => code }),
);

if (import.meta.main) process.exit(await Effect.runPromise(main));
