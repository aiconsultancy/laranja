import { expect } from "bun:test";

import { Effect, Schema } from "effect";

import type { State } from "../../src/release/index.ts";
import { Environment, type Scope } from "./environment.ts";
import type { Input } from "./fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";

export function coordinator(
  runtime: CoordinatorRuntime,
  scope: typeof Scope.Type,
) {
  const url = "https://coordinator.test/";
  const post = Effect.fnUntraced(function* (body: unknown) {
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(body);
    return yield* runtime.request(
      scope,
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encoded,
      }),
    );
  });
  const send = (input: Input) => post({ _tag: "Decide", input });
  return {
    post,
    seed: Effect.fnUntraced(function* (pointer: typeof State.Encoded) {
      expect((yield* post({ _tag: "Seed", scope, pointer })).status).toBe(201);
    }),
    send,
    decide: Effect.fnUntraced(function* (input: Input) {
      const response = yield* send(input);
      expect(response.status).toBe(200);
      return yield* Effect.promise<unknown>(() => response.json());
    }),
    state: Effect.gen(function* () {
      const response = yield* runtime.request(scope, new Request(url));
      expect(response.status).toBe(200);
      const body = yield* Effect.promise<unknown>(() => response.json());
      return yield* Schema.decodeUnknownEffect(Environment.definition.state)(
        body,
        { onExcessProperty: "error" },
      );
    }),
  };
}
