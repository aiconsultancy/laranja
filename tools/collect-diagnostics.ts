import { Clock, Context, Effect, Option, Schema } from "effect";

import {
  capture,
  collectionSources,
  limits,
  rejection,
  Release,
  Scope,
} from "./diagnostic-snapshot.ts";

export const Target = Schema.Struct({
  scope: Scope,
  candidate: Release,
  serving: Schema.NullOr(Release),
});
type Source = (typeof collectionSources)[number];
export const sourceBytes = 6 * 1024;
const decodeTarget = Schema.decodeUnknownOption(Target, {
  onExcessProperty: "error",
});
const Records = Schema.Unknown.pipe(Schema.Array, Schema.fromJsonString);
const decodeRecords = Schema.decodeOption(Records);
const encodeRecords = Schema.encodeOption(Records);
const encodeDocument = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
);
const encoder = new TextEncoder();
const overBudget = (text: string) =>
  text.length > sourceBytes || encoder.encode(text).byteLength > sourceBytes;

/** Read a bounded JSON.stringify array, optionally ending in one LF.
 * Readers must honour interruption and promptly release their resources. */
export class DiagnosticReader extends Context.Service<
  DiagnosticReader,
  {
    readonly read: (
      target: typeof Target.Type,
      source: Source,
    ) => Effect.Effect<string, "unavailable">;
  }
>()("laranja/tools/DiagnosticReader") {}

const collectSource = Effect.fn("DiagnosticReader.collect")(function* (
  target: typeof Target.Type,
  source: Source,
) {
  const reader = yield* DiagnosticReader;
  const startedAt = yield* Clock.currentTimeMillis;
  const input = yield* Effect.suspend(() => reader.read(target, source)).pipe(
    Effect.timeoutOption(limits.sourceMs),
    Effect.orElseSucceed(() => null),
    Effect.catchDefect(() => Effect.succeed(null)),
  );
  if (!input) return { state: "unavailable" } as const;
  if (Option.isNone(input)) return { state: "timed-out" } as const;
  if (overBudget(input.value)) return { state: "too-large" } as const;
  const records = decodeRecords(input.value);
  if (Option.isNone(records)) return { state: "malformed" } as const;
  // Reject duplicate keys and lossy number conversions before assembling the envelope.
  const encoded = encodeRecords(records.value);
  if (
    Option.isNone(encoded) ||
    (input.value !== encoded.value && input.value !== encoded.value + "\n")
  )
    return { state: "malformed" } as const;
  const completedAt = yield* Clock.currentTimeMillis;
  return {
    state: "captured",
    startedAt,
    completedAt,
    records: records.value,
  } as const;
});

/** One offline pass on first failure. Containment must run independently. */
export const collectDiagnostics = Effect.fn("Diagnostics.collect")(function* (
  pins: unknown,
) {
  const target = decodeTarget(pins);
  if (Option.isNone(target)) return rejection("malformed");
  const entries = yield* Effect.forEach(
    collectionSources,
    (source) =>
      collectSource(target.value, source).pipe(
        Effect.map((result) => [source, result] as const),
      ),
    { concurrency: collectionSources.length },
  );
  const capturedAt = yield* Clock.currentTimeMillis;
  const document = yield* encodeDocument({
    ...target.value,
    capturedAt,
    sources: Object.fromEntries(entries),
  }).pipe(Effect.option);
  if (Option.isNone(document)) return rejection("malformed");
  return yield* capture(new Blob([document.value]).stream(), "diagnostic");
});
