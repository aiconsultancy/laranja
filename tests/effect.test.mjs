import { expect, test } from "bun:test";

import { Effect } from "effect";

import { readClock } from "./fixtures/core.mjs";

test("the test host can run a shared Effect", () => {
  expect(Effect.runSync(readClock)).toBeNumber();
});
