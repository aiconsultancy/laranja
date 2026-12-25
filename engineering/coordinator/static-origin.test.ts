import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import type { DesiredBucket } from "./desired.ts";
import { Scope } from "./environment.ts";
import { withRuntime } from "./runtime.ts";
import { applyOrigin, originKey, readOrigin } from "./static-origin.ts";

const scope = Scope.make("example/app/production");
const sibling = Scope.make("example/app/staging");
const encode = Schema.encodeEffect(Schema.fromJsonString(Target));
const target = (generation: number, operation: string) =>
  Schema.decodeEffect(Target)({
    scope,
    generation,
    operation,
    plan: { kind: "static", release: "a".repeat(64), id: "b".repeat(64) },
  });

test(
  "the static origin compares the exact predecessor, respects revocation and survives restart",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const first = yield* target(6, "pilot");
          const next = yield* target(7, "promote");
          const refusal = new Response(null, { status: 403 });
          const deny = Effect.fail(refusal);
          expect(yield* readOrigin(bucket, scope)).toBeNull();
          expect(yield* applyOrigin(bucket, null, first, Effect.void)).toBe(
            "applied",
          );
          expect(yield* readOrigin(bucket, sibling)).toBeNull();
          expect(yield* applyOrigin(bucket, null, first, deny)).toBe("applied");
          const other = yield* target(6, "rival");
          expect(yield* applyOrigin(bucket, other, next, deny)).toBe(
            "conflict",
          );
          expect(yield* applyOrigin(bucket, first, other, deny)).toBe(
            "conflict",
          );
          expect(
            yield* applyOrigin(
              bucket,
              first,
              { ...next, scope: sibling },
              deny,
            ),
          ).toBe("conflict");
          expect(
            yield* Effect.flip(applyOrigin(bucket, first, next, deny)),
          ).toBe(refusal);
          expect(yield* readOrigin(bucket, scope)).toEqual(first);
          expect(yield* applyOrigin(bucket, first, next, Effect.void)).toBe(
            "applied",
          );
          yield* host.restart;
          expect(yield* readOrigin(yield* host.bucket, scope)).toEqual(next);
        }),
      ),
    ),
  30000,
);

test(
  "a competing create or switch between read and dispatch wins and only the identical winner is accepted",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const first = yield* target(6, "pilot");
          const next = yield* target(7, "promote");
          const rival = yield* target(7, "rival");
          const race = (winner: typeof Target.Type) =>
            encode(winner).pipe(
              Effect.orDie,
              Effect.flatMap((body) =>
                Effect.promise(() => bucket.put(originKey(scope), body)),
              ),
              Effect.asVoid,
            );
          expect(yield* applyOrigin(bucket, null, next, race(first))).toBe(
            "conflict",
          );
          expect(yield* readOrigin(bucket, scope)).toEqual(first);
          expect(yield* applyOrigin(bucket, first, next, race(rival))).toBe(
            "conflict",
          );
          expect(yield* readOrigin(bucket, scope)).toEqual(rival);
          const last = yield* target(8, "restore");
          // A successful put with a lost confirmation must not settle.
          let written = false;
          const interrupted: DesiredBucket = {
            get: (key) =>
              written
                ? Promise.reject(new Error("lost readback"))
                : bucket.get(key),
            put: (key, body, options) =>
              bucket.put(key, body, options).then((result) => {
                written = result !== null;
                return result;
              }),
          };
          expect(
            yield* Effect.flip(
              applyOrigin(interrupted, rival, last, Effect.void),
            ),
          ).toMatchObject({
            _tag: "ProviderUnavailable",
            phase: "read",
          });
          expect(yield* readOrigin(bucket, scope)).toEqual(last);
          const retained = yield* target(9, "retained");
          expect(
            yield* applyOrigin(bucket, last, retained, race(retained)),
          ).toBe("applied");
        }),
      ),
    ),
  30000,
);

test(
  "a malformed or cross-scope origin never becomes an empty origin",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const bucket = yield* host.bucket;
          const first = yield* target(6, "pilot");
          const foreign = yield* encode({ ...first, scope: sibling });
          const slug = yield* encode({
            ...first,
            plan: {
              ...first.plan,
              release: Target.fields.plan.fields.release.make("demo"),
            },
          });
          for (const body of ["", "{}", "x".repeat(8192), foreign, slug]) {
            yield* Effect.promise(() => bucket.put(originKey(scope), body));
            expect((yield* Effect.flip(readOrigin(bucket, scope))).phase).toBe(
              "read",
            );
            expect(
              yield* Effect.flip(applyOrigin(bucket, null, first, Effect.void)),
            ).toMatchObject({ _tag: "ProviderUnavailable" });
          }
        }),
      ),
    ),
  30000,
);
