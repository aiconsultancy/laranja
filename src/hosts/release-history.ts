import { Effect, Option, Schema } from "effect";

import {
  Evidence,
  Generation,
  ReleaseError,
  ReleaseRecord,
  Rollback,
  type State,
  Switch,
  SwitchTime,
  previousRelease,
} from "../release/index.ts";
import type { verifier } from "./access.ts";
import { create, error, put } from "./preview-receipt.ts";
import { readEvidence, releaseFailure } from "./release-evidence.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
type StoredObject = NonNullable<Awaited<ReturnType<Store["get"]>>>;

export const HistoryQuery = Schema.Struct({
  before: Schema.optionalKey(Generation),
});
export const isGeneration = (value: unknown) =>
  typeof value === "string" && /^(0|[1-9][0-9]*)$/.test(value);
export const historyQuery = Effect.fnUntraced(function* ({
  searchParams,
}: URL) {
  const pages = searchParams.getAll("before");
  if (!pages.length) return {};
  if (pages.length > 1 || !isGeneration(pages[0]))
    return yield* Effect.fail(error(400));
  return yield* Schema.decodeEffect(HistoryQuery)({
    before: Number(pages[0]),
  }).pipe(Effect.mapError(() => error(400)));
});
const pageSize = 10;
const Entry = Schema.Struct({
  ...ReleaseRecord.fields,
  change: Schema.NullOr(
    Schema.Struct({
      changeId: Evidence.fields.receipt.fields.changeId,
      head: Evidence.fields.receipt.fields.head,
      verifier: Evidence.fields.verifier,
    }),
  ),
  rollback: Schema.optionalKey(Rollback),
});
export const ReleaseHistory = Schema.Struct({
  generation: Generation,
  releases: Schema.Array(Entry).check(Schema.isMaxLength(pageSize)),
  next: Schema.NullOr(Generation),
});

const switchCodec = Schema.fromJsonString(Switch);
const recordCodec = Schema.fromJsonString(ReleaseRecord);
const recordPath = (generation: typeof Generation.Type) =>
  "releases/" + String(generation);

export const switchMetadata = (switched: typeof Switch.Type) =>
  Schema.encodeEffect(switchCodec)(switched).pipe(
    Effect.map((value) => ({ switched: value })),
  );

/** Unreadable details become null. They must never block the next release. */
export function liveRelease(
  state: typeof State.Type,
  item: Pick<StoredObject, "uploaded" | "customMetadata">,
): typeof ReleaseRecord.Type | undefined {
  if (!state.current) return undefined;
  return {
    generation: state.generation,
    artifactDigest: state.current,
    evidence: state.currentEvidence ?? null,
    switched: Option.getOrNull(
      Schema.decodeUnknownOption(switchCodec)(
        item.customMetadata?.["switched"],
      ),
    ),
    switchedAt: Option.getOrNull(
      Schema.decodeUnknownOption(SwitchTime)(item.uploaded?.getTime()),
    ),
  };
}

const unrecorded = { switched: null, switchedAt: null };
/**
 * Keep the outgoing release before replacing it. Retries and racing requests
 * write the same bytes, so an existing record is left alone. An older gateway
 * kept the release before that one only in the state, so save it too.
 */
export const archiveRelease = Effect.fn("history.archive")(function* (
  store: Store,
  state: typeof State.Type,
  live: typeof ReleaseRecord.Type,
) {
  const previous = live.switched ? undefined : previousRelease(state);
  const outgoing = previous ? [{ ...previous, ...unrecorded }, live] : [live];
  for (const release of outgoing) {
    const body = yield* Schema.encodeEffect(recordCodec)(release);
    yield* put(store, recordPath(release.generation), body, create);
  }
});

export const readRecord = Effect.fn("history.release")(function* (
  store: Store,
  generation: typeof Generation.Type,
) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(recordPath(generation)),
    catch: releaseFailure,
  });
  if (!item) return yield* ReleaseError.make({ reason: "no-rollback-target" });
  const body = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: releaseFailure,
  });
  // Ignore fields a later gateway may add. A damaged record is no target, and
  // must not hide the releases around it.
  return yield* Schema.decodeEffect(recordCodec)(body).pipe(
    Effect.filterOrFail(
      (record) => record.generation === generation,
      () => "filed under another generation",
    ),
    Effect.mapError(() => ReleaseError.make({ reason: "no-rollback-target" })),
  );
});

// A missing or mismatched proof leaves the release visible but not restorable.
const provenance = Effect.fnUntraced(function* (
  store: Store,
  { evidence, artifactDigest }: typeof ReleaseRecord.Type,
) {
  if (!evidence) return undefined;
  const proof = yield* Effect.option(readEvidence(store, evidence));
  return proof.pipe(
    Option.filter((p) => p.receipt.artifactDigest === artifactDigest),
    Option.getOrUndefined,
  );
});

/** Newest first. Omit releases that an older gateway did not record. */
export const readHistory = Effect.fn("history.read")(function* (
  store: Store,
  actor: Actor,
  state: typeof State.Type,
  live: typeof ReleaseRecord.Type | undefined,
  { before }: typeof HistoryQuery.Type,
) {
  const newest = Math.min((before ?? Infinity) - 1, state.generation);
  const oldest = Math.max(newest - pageSize + 1, 1);
  const generations = Array.from(
    { length: Math.max(newest - oldest + 1, 0) },
    (_, i) => Generation.make(newest - i),
  );
  const previous = previousRelease(state);
  const load = Effect.fnUntraced(function* (
    generation: typeof Generation.Type,
  ) {
    if (generation === live?.generation) return live;
    const saved = yield* readRecord(store, generation).pipe(
      Effect.catchIf(
        (cause) => cause.reason === "no-rollback-target",
        () => Effect.succeed(undefined),
      ),
    );
    // Rollback trusts the live state for this release, so show the same one.
    if (generation !== previous?.generation) return saved;
    return saved?.artifactDigest === previous.artifactDigest &&
      saved.evidence === previous.evidence
      ? saved
      : { ...previous, ...unrecorded };
  });
  const entry = Effect.fnUntraced(function* (
    generation: typeof Generation.Type,
  ) {
    const release = yield* load(generation);
    if (!release) return [];
    const proof = yield* provenance(store, release);
    const restorable =
      proof &&
      release.artifactDigest !== state.current &&
      actor.allowed("rollback");
    const row: typeof Entry.Type = {
      ...release,
      change: proof
        ? {
            changeId: proof.receipt.changeId,
            head: proof.receipt.head,
            verifier: proof.verifier,
          }
        : null,
      ...(restorable
        ? {
            rollback: {
              action: "rollback",
              generation: state.generation,
              to: generation,
            },
          }
        : {}),
    };
    return [row];
  });
  const rows = yield* Effect.forEach(generations, entry, { concurrency: 4 });
  const result: typeof ReleaseHistory.Type = {
    generation: state.generation,
    releases: rows.flat(),
    next: oldest > 1 && newest >= oldest ? Generation.make(oldest) : null,
  };
  return result;
});
