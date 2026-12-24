import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Scope } from "./environment.ts";
import { request } from "./fixture.ts";
import { withRuntime } from "./runtime.ts";
import { history } from "./static-fixture.ts";

test(
  "only the addressed static seed can initialise a journal, once",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const { state, reserve } = yield* history("legacy");
          const scope = Scope.make(request.scope);
          const post = (body: unknown) =>
            Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
              body,
            ).pipe(
              Effect.flatMap((encoded) =>
                host.request(
                  scope,
                  new Request("https://host.test/", {
                    method: "POST",
                    body: encoded,
                  }),
                ),
              ),
              Effect.map((response) => response.status),
            );
          const seed = { _tag: "Seed", scope, pointer: state };
          const decide = { _tag: "Decide", input: reserve };
          const foreign = "other/demo/staging";
          expect(yield* post(decide)).toBe(409);
          expect(yield* post({ ...seed, scope: foreign })).toBe(403);
          expect(
            yield* post({ ...seed, pointer: { ...state, generation: -1 } }),
          ).toBe(400);
          expect(yield* post(seed)).toBe(201);
          expect(
            yield* post({ ...decide, input: { ...reserve, scope: foreign } }),
          ).toBe(403);
          expect(
            yield* post({ ...decide, input: { ...reserve, authority: true } }),
          ).toBe(400);
          expect(yield* post(decide)).toBe(200);
          yield* host.restart;
          expect(yield* post(seed)).toBe(200);
          expect(
            yield* post({
              ...decide,
              input: { ...reserve, actor: "user:other" },
            }),
          ).toBe(409);
          expect(
            yield* post({
              ...decide,
              input: { ...reserve, plan: { ...reserve.plan, id: "another" } },
            }),
          ).toBe(409);
          expect(
            yield* post({ ...seed, pointer: { ...state, generation: 18 } }),
          ).toBe(409);
          const response = yield* host.request(
            scope,
            new Request("https://host.test/"),
          );
          expect(yield* Effect.promise(() => response.json())).toMatchObject({
            _tag: "reserved",
            staticScope: scope,
            generation: state.generation,
            live: state.current,
          });
        }),
      ),
    ),
  30000,
);
