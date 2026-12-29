import { DateTime, Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { hash } from "./import-site.ts";

// File output of the Playwright 1.59.1 JSON reporter. Only a single,
// unsharded project and one ordinary attempt per spec are supported.
const metadata = [Schema.Record(Schema.String, Schema.Unknown)] as const;
const Project = Schema.StructWithRest(
  Schema.Struct({
    id: Schema.String,
    name: Schema.String,
    repeatEach: Schema.Literal(1),
    retries: Schema.Literal(0),
  }),
  metadata,
);
const startTime = Schema.String.check(
  Schema.makeFilter((value) => {
    const utc = DateTime.make(value);
    return Option.isSome(utc) && DateTime.formatIso(utc.value) === value;
  }),
).pipe(Schema.decodeTo(Schema.DateTimeUtcFromString));
const Report = Schema.Struct({
  config: Schema.StructWithRest(
    Schema.Struct({
      version: Schema.Literal("1.59.1"),
      reporter: Schema.Tuple([Schema.Tuple([Schema.Literal("json")])]),
      shard: Schema.Null,
      projects: Schema.Tuple([Project]),
    }),
    metadata,
  ),
  suites: Schema.NonEmptyArray(Schema.Unknown),
  errors: Schema.Tuple([]),
  stats: Schema.Struct({
    startTime,
    duration: Schema.Number.check(
      Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
    ),
    expected: Schema.Natural,
    unexpected: Schema.Natural,
    skipped: Schema.Literal(0),
    flaky: Schema.Literal(0),
  }),
});
const location = Schema.Struct({
  file: Schema.NonEmptyString,
  line: Schema.Natural,
  column: Schema.Natural,
});
const error = Schema.Struct({
  message: Schema.NonEmptyString,
  location: Schema.optionalKey(location),
});
const locatedError = Schema.Struct({
  message: Schema.NonEmptyString,
  stack: Schema.NonEmptyString,
  snippet: Schema.optionalKey(Schema.NonEmptyString),
  location,
});
// One failure per attempt. Keep unsupported diagnostics out of this profile.
const rawError = Schema.Union([
  Schema.Struct({ value: Schema.NonEmptyString }),
  Schema.Struct({ message: Schema.NonEmptyString }),
  locatedError,
]);
const opaque = Schema.Array(Schema.Unknown);
const Attempt = Schema.Struct({
  workerIndex: Schema.Natural,
  parallelIndex: Schema.Natural,
  status: Schema.Literals(["passed", "failed"]),
  duration: Schema.Natural,
  error: Schema.optionalKey(rawError),
  errorLocation: Schema.optionalKey(location),
  errors: Schema.Array(error),
  stdout: opaque,
  stderr: opaque,
  retry: Schema.Literal(0),
  startTime,
  annotations: opaque,
  attachments: opaque,
});
const Test = Schema.Struct({
  timeout: Schema.Natural,
  annotations: opaque,
  expectedStatus: Schema.Literal("passed"),
  projectId: Schema.String,
  projectName: Schema.String,
  results: Schema.Tuple([Attempt]),
  status: Schema.Literals(["expected", "unexpected"]),
});
const Spec = Schema.Struct({
  ...location.fields,
  title: Schema.NonEmptyString,
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{20}-[a-f0-9]{20}$/)),
  ok: Schema.Boolean,
  tags: Schema.Array(Schema.String),
  tests: Schema.Tuple([Test]),
});
const Suite = Schema.Struct({
  ...location.fields,
  title: Schema.String,
  specs: Schema.Array(Spec),
  suites: Schema.Unknown.pipe(Schema.NonEmptyArray, Schema.optionalKey),
}).check(
  Schema.makeFilter(
    ({ specs, suites }) => specs.length > 0 || suites !== undefined,
  ),
);
export const PlaywrightReportDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("PlaywrightReportDigest"));
const strict = { onExcessProperty: "error" } as const;
const suite = Schema.decodeUnknownOption(Suite, strict);
const report = Schema.decodeUnknownOption(Report, strict);
const json = Schema.fromJsonString(Schema.Unknown, { space: 2 });
const read = Schema.decodeOption(json);
const write = Schema.encodeOption(json);
const invalid = () => PlanError.make({ phase: "evidence" });

// Bound even unconsumed metadata before re-encoding with indentation.
function shallow(value: unknown, depth = 0): boolean {
  if (typeof value !== "object" || value === null) return true;
  return (
    depth < 32 &&
    Object.values(value).every((child) => shallow(child, depth + 1))
  );
}

const sameLocation = Schema.toEquivalence(location);
function consistentErrors({
  status,
  error: raw,
  errors,
  errorLocation,
}: typeof Attempt.Type) {
  if (status === "passed") return !raw && errors.length === 0 && !errorLocation;
  const [formatted] = errors;
  if (!raw || !formatted || errors.length !== 1) return false;
  if (!("stack" in raw))
    return (
      !errorLocation &&
      !formatted.location &&
      formatted.message === ("value" in raw ? raw.value : raw.message)
    );
  return (
    !!errorLocation &&
    !!formatted.location &&
    sameLocation(raw.location, errorLocation) &&
    sameLocation(raw.location, formatted.location) &&
    matchesStack(raw, formatted.message)
  );
}

// Accept only bare source positions and simple named calls. Every line
// after the message must be a complete frame in this runner profile.
const named = /^(?:async )?[A-Za-z_$][\w.$]* \(([^()]+)\)$/;
const position = /^(?:[A-Za-z]:)?[A-Za-z0-9_@./\\-]+:[1-9]\d*:[1-9]\d*$/;
function frameLocation(line: string) {
  const prefix = "    at ";
  if (!line.startsWith(prefix)) return;
  const frame = line.slice(prefix.length);
  const source = named.exec(frame)?.[1] ?? frame;
  return position.test(source) ? source : undefined;
}

// The ordinary reporter inserts the source snippet between the original
// message and stack. Compare text only. Never resolve a reported file.
function matchesStack(raw: typeof locatedError.Type, formatted: string) {
  const {
    message,
    stack,
    snippet,
    location: { file, line, column },
  } = raw;
  const frames = stack.slice(message.length);
  const marker = "\n    at ";
  if (!stack.startsWith(message) || stack.indexOf(marker) !== message.length)
    return false;
  const [first, ...rest] = frames.slice(1).split("\n");
  const source = file + ":" + line + ":" + column;
  return (
    first !== undefined &&
    frameLocation(first) === source &&
    rest.every((frame) => frameLocation(frame) !== undefined) &&
    !snippet?.includes("\u001b") &&
    formatted === message + (snippet ? "\n\n" + snippet : "") + frames
  );
}

function agrees(
  spec: typeof Spec.Type,
  project: typeof Project.Type,
  stats: typeof Report.Type.stats,
) {
  const [test] = spec.tests;
  const [attempt] = test.results;
  const passed = attempt.status === "passed";
  const offset =
    DateTime.toEpochMillis(attempt.startTime) -
    DateTime.toEpochMillis(stats.startTime);
  return (
    test.projectId === project.id &&
    test.projectName === project.name &&
    passed === spec.ok &&
    passed === (test.status === "expected") &&
    consistentErrors(attempt) &&
    offset >= 0 &&
    offset <= Math.ceil(stats.duration) - attempt.duration
  );
}

function corroborates(
  { config, suites, stats }: typeof Report.Type,
  code: 0 | 1,
  durationMs: number,
) {
  const [project] = config.projects;
  const seen = new Set<string>();
  const pending = [...suites];
  let failures = 0;
  while (pending.length) {
    const next = suite(pending.pop());
    if (Option.isNone(next)) return false;
    const { specs, suites: nested } = next.value;
    if (nested) pending.push(...nested);
    for (const spec of specs) {
      if (
        seen.size >= 256 ||
        seen.has(spec.id) ||
        !agrees(spec, project, stats)
      )
        return false;
      seen.add(spec.id);
      if (!spec.ok) failures++;
    }
  }
  return (
    seen.size > 0 &&
    stats.duration <= durationMs &&
    stats.expected === seen.size - failures &&
    stats.unexpected === failures &&
    code === (failures ? 1 : 0)
  );
}

// A single immutable UTF-8 snapshot drives both parsing and authentication.
// Match the reporter's file encoding before projecting away any metadata.
// Duplicate keys, noncanonical numbers and a leading BOM cannot disappear.
export const checkPlaywright = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  code: 0 | 1,
  durationMs: number,
) {
  if (!bytes.byteLength || bytes.byteLength > 262144) return yield* invalid();
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: invalid,
  });
  const raw = read(text);
  if (
    Option.isNone(raw) ||
    !shallow(raw.value) ||
    Option.getOrUndefined(write(raw.value)) !== text
  )
    return yield* invalid();
  const parsed = report(raw.value);
  if (Option.isNone(parsed) || !corroborates(parsed.value, code, durationMs))
    return yield* invalid();
  return PlaywrightReportDigest.make(hash(text));
});
