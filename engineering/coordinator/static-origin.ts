import { Effect, Schema } from "effect";

import { Receipt } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import type { DesiredBucket } from "./desired.ts";
import type { Scope } from "./environment.ts";
import { ProviderUnavailable } from "./provider.ts";

// Only the coordinator can write this private R2 destination. Its pointer
// remains separate from the desired manifest, including during handover.
export const originKey = (scope: typeof Scope.Type) =>
  `origin/${scope}/current.json`;

const codec = Schema.fromJsonString(Target);
const decode = Schema.decodeEffect(codec, { onExcessProperty: "error" });
const encode = Schema.encodeEffect(codec, { onExcessProperty: "error" });
const same = Schema.toEquivalence(Schema.NullOr(Target));
const digest = Schema.is(Receipt.fields.artifactDigest);
const isStatic = (target: typeof Target.Type) =>
  target.generation > 0 &&
  target.plan.kind === "static" &&
  digest(target.plan.release);
const readError = (cause: unknown) =>
  ProviderUnavailable.make({ phase: "read", cause });
const switchError = (cause: unknown) =>
  ProviderUnavailable.make({ phase: "switch", cause });

const load = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  scope: typeof Scope.Type,
) {
  const entry = yield* Effect.tryPromise({
    try: () => bucket.get(originKey(scope)),
    catch: readError,
  });
  if (!entry) return null;
  if (entry.size <= 0 || entry.size > 4096 || !entry.etag)
    return yield* readError("Invalid origin metadata");
  const target = yield* Effect.tryPromise({
    try: () => entry.text(),
    catch: readError,
  }).pipe(
    Effect.flatMap((body) => decode(body).pipe(Effect.mapError(readError))),
  );
  if (target.scope !== scope || !isStatic(target))
    return yield* readError("Invalid static origin target");
  return { target, etag: entry.etag };
});

export const readOrigin = Effect.fn("staticOrigin.read")(function* (
  bucket: DesiredBucket,
  scope: typeof Scope.Type,
) {
  return (yield* load(bucket, scope))?.target ?? null;
});

export const applyOrigin = Effect.fn("staticOrigin.apply")(function* (
  bucket: DesiredBucket,
  previous: typeof Target.Type | null,
  target: typeof Target.Type,
  beforeWrite: Effect.Effect<void, Response>,
): Effect.fn.Return<"applied" | "conflict", ProviderUnavailable | Response> {
  if (
    !isStatic(target) ||
    (previous !== null &&
      (previous.scope !== target.scope ||
        previous.generation >= target.generation))
  )
    return "conflict";
  const current = yield* load(bucket, target.scope);
  if (current && same(current.target, target)) return "applied";
  if (!same(current?.target ?? null, previous)) return "conflict";
  const onlyIf = current
    ? { etagMatches: current.etag }
    : { etagDoesNotMatch: "*" };
  const bytes = new TextEncoder().encode(
    yield* encode(target).pipe(Effect.mapError(switchError)),
  );
  yield* beforeWrite;
  yield* Effect.tryPromise({
    try: () => bucket.put(originKey(target.scope), bytes, { onlyIf }),
    catch: switchError,
  });
  // A concurrent identical winner is safe. A write response on its own
  // never authorises acknowledgement or the next settled read.
  return same(yield* readOrigin(bucket, target.scope), target)
    ? "applied"
    : "conflict";
});
