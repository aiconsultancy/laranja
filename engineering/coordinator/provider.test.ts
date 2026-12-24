import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import { Generation, Scope } from "./environment.ts";
import { withRuntime } from "./runtime.ts";

const url = "https://provider.test/";

test(
  "the provider conditionally switches one winner and keeps operation IDs scoped",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const namespace = yield* runtime.provider;
          const scope = Scope.make("example/app/staging");
          const sibling = Scope.make("example/app/testing");
          const initial = yield* Schema.decodeEffect(Target)({
            scope,
            operation: "initial",
            generation: 1,
            plan: { release: "first", id: "initial" },
          });
          const next = yield* Schema.decodeEffect(Target)({
            scope,
            operation: "next",
            generation: 2,
            plan: { release: "second", id: "next" },
          });
          const contender = yield* Schema.decodeEffect(Target)({
            ...next,
            operation: "contender",
          });
          const stub = namespace.get(namespace.idFromName(scope));
          const isolated = namespace.get(namespace.idFromName(sibling));
          const post = Effect.fnUntraced(function* (
            previous: typeof Target.Type | null,
            target: typeof Target.Type,
            to: typeof stub = stub,
          ) {
            const body = yield* Schema.encodeEffect(
              Schema.fromJsonString(Schema.Unknown),
            )({ previous, target });
            const response = yield* Effect.promise((signal) =>
              to.fetch(url, { method: "POST", body, signal }),
            );
            return response.status;
          });
          const read = Effect.fnUntraced(function* (to: typeof stub = stub) {
            const response = yield* Effect.promise((signal) =>
              to.fetch(url, { signal }),
            );
            expect(response.status).toBe(200);
            return yield* Effect.promise<unknown>(() => response.json());
          });

          expect(yield* post(null, initial)).toBe(200);
          expect(yield* post(null, initial)).toBe(200);
          expect(yield* post(initial, next, isolated)).toBe(403);
          expect(
            yield* post(initial, { ...next, scope: sibling }, isolated),
          ).toBe(403);
          expect(yield* read(isolated)).toEqual({
            target: null,
            attempts: 0,
            switches: 0,
          });
          expect(yield* post({ ...initial, plan: next.plan }, next)).toBe(409);
          expect(
            yield* post(initial, { ...next, generation: initial.generation }),
          ).toBe(409);

          const outcomes = yield* Effect.all(
            [post(initial, next), post(initial, contender)],
            { concurrency: 2 },
          );
          expect(outcomes.toSorted((left, right) => left - right)).toEqual([
            200, 409,
          ]);
          const winner = outcomes[0] === 200 ? next : contender;
          expect(
            yield* post(winner, { ...initial, generation: Generation.make(3) }),
          ).toBe(409);
          expect(yield* read()).toEqual({
            target: winner,
            attempts: 7,
            switches: 2,
          });
          const siblingTarget = { ...initial, scope: sibling };
          expect(yield* post(null, siblingTarget, isolated)).toBe(200);
          expect(yield* read(isolated)).toEqual({
            target: siblingTarget,
            attempts: 1,
            switches: 1,
          });
        }),
      ),
    ),
  30_000,
);
