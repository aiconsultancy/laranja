import type {
  R2Conditional,
  R2Object,
  R2ObjectBody,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema, type SchemaAST } from "effect";

import { Target } from "./delivery.ts";
import type { Scope } from "./environment.ts";

export interface DesiredBucket {
  get(
    key: string,
  ): Promise<Pick<
    R2ObjectBody,
    "size" | "etag" | "text" | "arrayBuffer"
  > | null>;
  put(
    key: string,
    body: Uint8Array,
    options: { onlyIf: R2Conditional },
  ): Promise<Pick<R2Object, "etag"> | null>;
}

export class DesiredUnavailable extends Schema.TaggedError<DesiredUnavailable>()(
  "DesiredUnavailable",
  {
    phase: Schema.Literals([
      "encode",
      "read-manifest",
      "write-manifest",
      "read-pointer",
      "write-pointer",
    ]),
    cause: Schema.Defect(),
  },
) {}

const codec = Schema.fromJsonString(Target);
const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const encode = Schema.encodeEffect(codec, strict);
const decode = Schema.decodeOption(codec, strict);
const equivalent = Schema.toEquivalence(Target);
const createOnly = { etagDoesNotMatch: "*" };

export function manifestKey({ scope, generation }: typeof Target.Type) {
  return `coordinator/${scope}/manifests/${generation}.json`;
}

export function pointerKey(scope: typeof Scope.Type) {
  return `coordinator/${scope}/desired.json`;
}

function attempt<A>(phase: DesiredUnavailable["phase"], run: () => Promise<A>) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => DesiredUnavailable.make({ phase, cause }),
  });
}

const readManifest = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  key: string,
  expected: Uint8Array,
) {
  const object = yield* attempt("read-manifest", () => bucket.get(key));
  if (!object) return null;
  if (object.size !== expected.byteLength) return false;
  const actual = yield* attempt("read-manifest", () => object.arrayBuffer());
  return (
    actual.byteLength === expected.byteLength &&
    new Uint8Array(actual).every((byte, index) => byte === expected[index])
  );
});

const readPointer = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  key: string,
  maxBytes?: number,
) {
  const object = yield* attempt("read-pointer", () => bucket.get(key));
  if (!object) return null;
  if (
    maxBytes !== undefined &&
    (!Number.isSafeInteger(object.size) ||
      object.size <= 0 ||
      object.size > maxBytes)
  )
    return { etag: object.etag, target: null };
  const body = yield* attempt("read-pointer", () => object.text());
  return { etag: object.etag, target: Option.getOrNull(decode(body)) };
});

function matches(
  expected: typeof Target.Type,
  actual: typeof Target.Type | null | undefined,
) {
  return actual != null && equivalent(expected, actual);
}

function encodeBytes(target: typeof Target.Type) {
  return encode(target).pipe(
    Effect.map((body) => new TextEncoder().encode(body)),
    Effect.mapError((cause) =>
      DesiredUnavailable.make({ phase: "encode", cause }),
    ),
  );
}

export const matchesDesired = Effect.fn("coordinator.matchesDesired")(
  function* (
    bucket: DesiredBucket,
    target: typeof Target.Type,
    maxPointerBytes?: number,
  ) {
    const current = yield* readPointer(
      bucket,
      pointerKey(target.scope),
      maxPointerBytes,
    );
    if (!matches(target, current?.target)) return false;
    return yield* matchesManifest(bucket, target);
  },
);

export const matchesManifest = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  target: typeof Target.Type,
) {
  const bytes = yield* encodeBytes(target);
  return (yield* readManifest(bucket, manifestKey(target), bytes)) === true;
});

const manifestAvailable = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  target: typeof Target.Type,
) {
  const bytes = yield* encodeBytes(target);
  return (yield* readManifest(bucket, manifestKey(target), bytes)) !== false;
});

// A new execution must still be able to advance from the applied generation.
// Unlike a Deliver retry, it cannot explain an already advanced pointer.
export const canPrepareDelivery = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  base: typeof Target.Type,
  previous: typeof Target.Type | null,
) {
  if (base.generation === Number.MAX_SAFE_INTEGER) return false;
  if (previous) {
    if (!(yield* matchesDesired(bucket, previous))) return false;
  } else if (
    yield* attempt("read-pointer", () => bucket.get(pointerKey(base.scope)))
  )
    return false;
  return yield* manifestAvailable(
    bucket,
    Target.make({
      ...base,
      generation: Target.fields.generation.make(base.generation + 1),
    }),
  );
});

// A fresh rollback can resume after writing its immutable manifest, but
// never replace a different manifest occupying the same generation.
export const deliveryReady = Effect.fnUntraced(function* (
  bucket: DesiredBucket,
  target: typeof Target.Type,
  predecessor: typeof Target.Type | null,
) {
  if (yield* matchesDesired(bucket, target)) return true;
  if (!predecessor || !(yield* matchesDesired(bucket, predecessor)))
    return false;
  return yield* manifestAvailable(bucket, target);
});

export const advance = Effect.fn("coordinator.advanceDesired")(function* (
  bucket: DesiredBucket,
  previous: typeof Target.Type | null,
  target: typeof Target.Type,
  stopAfterManifest: boolean,
  beforeManifest: Effect.Effect<void, Response>,
  beforePointer = beforeManifest,
): Effect.fn.Return<
  "ready" | "conflict" | "interrupted",
  DesiredUnavailable | Response
> {
  if (
    previous &&
    (previous.scope !== target.scope ||
      previous.generation >= target.generation)
  )
    return "conflict";

  const key = pointerKey(target.scope);
  const current = yield* readPointer(bucket, key);
  const alreadyReady = matches(target, current?.target);
  const expectedPointer =
    previous === null ? current === null : matches(previous, current?.target);
  if (!alreadyReady && !expectedPointer) return "conflict";

  const manifest = manifestKey(target);
  const bytes = yield* encodeBytes(target);
  const existing = yield* readManifest(bucket, manifest, bytes);
  if (existing === false) return "conflict";
  if (existing === null) {
    if (alreadyReady) return "conflict";
    yield* beforeManifest;
    const saved = yield* attempt("write-manifest", () =>
      bucket.put(manifest, bytes, { onlyIf: createOnly }),
    );
    if (!saved && (yield* readManifest(bucket, manifest, bytes)) !== true)
      return "conflict";
  }
  if (alreadyReady) return "ready";
  if (stopAfterManifest) return "interrupted";

  yield* beforePointer;
  const written = yield* attempt("write-pointer", () =>
    bucket.put(key, bytes, {
      onlyIf: current ? { etagMatches: current.etag } : createOnly,
    }),
  );
  if (written) return "ready";
  const winner = yield* readPointer(bucket, key);
  return matches(target, winner?.target) ? "ready" : "conflict";
});
