import { Clock, Effect } from "effect";

export const readClock = Effect.gen(function* () {
  return yield* Clock.currentTimeMillis;
});
