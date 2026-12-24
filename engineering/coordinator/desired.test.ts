import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import {
  advance,
  manifestKey,
  matchesDesired,
  pointerKey,
  type DesiredBucket,
} from "./desired.ts";
import { withRuntime } from "./runtime.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(Target));
const decode = Schema.decodeEffect(Target);
const target = (environment: string, generation: number, plan: string) =>
  decode({
    scope: "example/demo/" + environment,
    operation: "promotion-" + generation,
    generation,
    plan: { id: plan, release: "r42" },
  });

function overtake(
  bucket: DesiredBucket,
  key: string,
  winner: string,
): DesiredBucket {
  return {
    get: (name) => bucket.get(name),
    put(name, body, options) {
      if (name !== key) return bucket.put(name, body, options);
      // Run a competing conditional write after the adapter's read.
      return bucket
        .put(name, new TextEncoder().encode(winner), options)
        .then((written) => {
          expect(written).not.toBeNull();
          return bucket.put(name, body, options);
        });
    },
  };
}

test(
  "a lost desired-pointer CAS accepts the identical winner and preserves a foreign winner",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const first = yield* target("staging", 1, "plan-a");
          const second = yield* target("staging", 2, "plan-b");
          const third = yield* target("staging", 3, "plan-c");
          const foreign = yield* target("other", 3, "plan-c");
          const sameWinner = yield* encode(second);
          const foreignWinner = yield* encode(foreign);
          const key = pointerKey(first.scope);
          expect(yield* advance(bucket, null, first, false, Effect.void)).toBe(
            "ready",
          );
          expect(
            yield* advance(
              overtake(bucket, key, sameWinner),
              first,
              second,
              false,
              Effect.void,
            ),
          ).toBe("ready");
          expect(yield* matchesDesired(bucket, second)).toBe(true);
          expect(
            yield* advance(
              overtake(bucket, key, foreignWinner),
              second,
              third,
              false,
              Effect.void,
            ),
          ).toBe("conflict");
          const pointer = yield* Effect.promise(() => bucket.get(key));
          expect(
            yield* Effect.promise(
              () => pointer?.text() ?? Promise.resolve(null),
            ),
          ).toBe(foreignWinner);
          expect(yield* matchesDesired(bucket, third)).toBe(false);
        }),
      ),
    ),
  30000,
);

test(
  "desired storage refuses missing predecessors and preserves mismatched immutable bytes",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const first = yield* target("staging", 1, "plan-a");
          const second = yield* target("staging", 2, "plan-b");
          expect(
            yield* advance(bucket, first, second, false, Effect.void),
          ).toBe("conflict");
          expect(
            yield* Effect.promise(() => bucket.get(manifestKey(second))),
          ).toBeNull();

          const key = manifestKey(first);
          const collision = yield* target("staging", 1, "plan-x").pipe(
            Effect.flatMap(encode),
          );
          expect(
            yield* advance(
              overtake(bucket, key, collision),
              null,
              first,
              false,
              Effect.void,
            ),
          ).toBe("conflict");
          const manifest = yield* Effect.promise(() => bucket.get(key));
          expect(
            yield* Effect.promise(
              () => manifest?.text() ?? Promise.resolve(null),
            ),
          ).toBe(collision);
          expect(
            yield* Effect.promise(() => bucket.get(pointerKey(first.scope))),
          ).toBeNull();
        }),
      ),
    ),
  30000,
);

test(
  "withdrawn authority after a manifest prevents the pointer write",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const next = yield* target("staging", 1, "plan-a");
          const revoked = new Response(null, { status: 403 });
          const guard = Effect.gen(function* () {
            const exists = yield* Effect.promise(() =>
              bucket.get(manifestKey(next)),
            );
            if (exists) return yield* Effect.fail(revoked);
          });
          expect(
            yield* Effect.flip(advance(bucket, null, next, false, guard)),
          ).toBe(revoked);
          expect(
            yield* Effect.promise(() => bucket.get(manifestKey(next))),
          ).not.toBeNull();
          expect(
            yield* Effect.promise(() => bucket.get(pointerKey(next.scope))),
          ).toBeNull();
        }),
      ),
    ),
  30000,
);
