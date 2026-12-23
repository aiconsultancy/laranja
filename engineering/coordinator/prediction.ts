import { expect } from "bun:test";
import { strictEqual } from "node:assert";

import { DateTime, Effect, Schema } from "effect";

import { Change, Environment } from "./environment.ts";
import { type Input } from "./fixture.ts";

export type Model = typeof Environment.definition.state.Type;

const predict = Effect.fnUntraced(function* (state: Model, input: Input) {
  const change = yield* Schema.decodeEffect(Change)(input);
  return Environment.predict(state, change, { now: DateTime.makeUnsafe(0) });
});

export const accept = Effect.fnUntraced(function* (state: Model, input: Input) {
  const outcome = yield* predict(state, input);
  strictEqual(outcome._tag, "Accepted");
  expect(outcome.envelopes).toMatchObject([{ id: input.scope }]);
  return outcome.state;
});

export const refuse = Effect.fnUntraced(function* (
  state: Model,
  input: Input,
  reason: (typeof Change.rejects)[0]["Type"]["reason"],
) {
  expect(yield* predict(state, input)).toMatchObject({
    _tag: "Rejected",
    rejection: { _tag: "Denied", reason },
  });
});
