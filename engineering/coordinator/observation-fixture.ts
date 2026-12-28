import { Clock, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { inspectGeneration } from "../../src/hosts/site-probe.ts";
import { Target } from "./delivery.ts";
import { measureApplied } from "./observe.ts";
import { observer, scope } from "./signed-fixture.ts";

// Workerd keeps real time. Start the simulated public route's window early
// enough that the final sample starts now, after the acknowledged switch.
export const probeWindow = (
  live: typeof Target.Type,
  page: (sample: number) => Uint8Array,
  lastSample: number,
  ...flags: string[]
) =>
  Effect.gen(function* () {
    const clock = yield* TestClock.make();
    const now = yield* Clock.currentTimeMillis;
    yield* clock.setTime(now - lastSample * 1250);
    let samples = 0;
    const fiber = yield* measureApplied(
      ["https://site.example.org", scope, observer, ...flags],
      yield* Schema.encodeEffect(Schema.fromJsonString(Target))(live),
      (origin, generation, expected, mismatch) =>
        inspectGeneration(
          {
            get: (url) => {
              const isPage = url === origin + "/";
              return Effect.succeed({
                status: isPage ? 200 : 404,
                headers: { "x-laranja-generation": String(live.generation) },
                stream: isPage ? Stream.make(page(samples++)) : Stream.empty,
              });
            },
          },
          origin,
          generation,
          expected,
          mismatch,
        ),
    ).pipe(Effect.provideService(Clock.Clock, clock), Effect.forkChild);
    yield* clock.adjust("30 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.scoped);
