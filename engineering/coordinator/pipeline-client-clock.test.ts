import { expect, test } from "bun:test";

import { Effect, Clock, Duration } from "effect";

import { gatewayHandler } from "../../src/hosts/gateway.ts";
import {
  PipelineDeadline,
  projectCommand,
} from "../../src/hosts/project-cli.ts";
import { verificationClock } from "../../src/hosts/verification-clock.ts";
import { fixture as site } from "../../tests/site-fixture.ts";
import { origin } from "./managed-pipeline-fixture.ts";

test.each(["gap", "expiry", "rewind", "construction"])(
  "the local CLI budgets the POST at dispatch (%s)",
  (mode) =>
    Effect.gen(function* () {
      const source = yield* Clock.Clock;
      let first = true;
      const deadline = 1000000000n;
      const dispatched =
        mode === "rewind"
          ? 1n
          : mode === "expiry"
            ? deadline
            : deadline - 12000000n;
      const budgets: number[] = [];
      let posted = false;
      let ran = false;
      let closed = false;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      const makeRequest = () => {
        posted = true;
        return new Request(origin + "/p/project", {
          method: "POST",
          headers: { "Cf-Access-Jwt-Assertion": "local" },
          body: new ReadableStream<Uint8Array>(
            {
              cancel() {
                return execute(
                  Effect.sync(() => {
                    closed = true;
                  }).pipe(Effect.delay("10 millis")),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        });
      };
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        currentTimeMillis: source.currentTimeMillis,
        currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => {
          if (posted && mode === "construction") return deadline;
          if (!first) return dispatched;
          first = false;
          return 200000000n;
        },
        sleep: (duration) => {
          budgets.push(Duration.toMillis(duration));
          return Effect.yieldNow;
        },
      };
      const read = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(deadline),
          request: makeRequest,
          post: () =>
            Effect.suspend(() => {
              ran = true;
              return Effect.never;
            }),
        },
      });
      expect(
        (yield* Effect.flip(
          read.pipe(Effect.provideService(Clock.Clock, clock)),
        )).phase,
      ).toBe("access");
      expect(posted).toBe(mode === "gap" || mode === "construction");
      expect(ran).toBe(mode === "gap");
      expect(closed).toBe(posted);
      expect(budgets).toEqual(posted ? [12] : []);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an effectful clock failure cannot be hidden by a later successful sample", () =>
  Effect.gen(function* () {
    const source = yield* Clock.Clock;
    let fault = true;
    const sampled = verificationClock(
      {
        currentTimeMillis: Effect.sync(() => {
          if (fault) throw new Error("offline clock unavailable");
          return 10;
        }),
        currentTimeMillisUnsafe: () => 10,
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        sleep: (duration) => source.sleep(duration),
      },
      0,
    );
    expect((yield* Effect.exit(sampled.clock.currentTimeMillis))._tag).toBe(
      "Failure",
    );
    fault = false;
    expect(yield* sampled.clock.currentTimeMillis).toBe(10);
    expect(sampled.validAt(() => true, 10, 10)).toBe(false);
  }).pipe(Effect.runPromise));

test.each(["abort", "post delay", "clone"])(
  "early refusal at gateway admission joins cancellation on %s",
  (mode) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const source = yield* Clock.Clock;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      const env = site().env;
      let started = false;
      let closed = false;
      let verified = false;
      let delayed = false;
      const gate = gatewayHandler(() =>
        Effect.suspend(() => {
          verified = true;
          return Effect.fail(new Response(null, { status: 403 }));
        }),
      );
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        currentTimeMillis: source.currentTimeMillis,
        currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => (delayed ? 1000000n : 0n),
        sleep: () => source.sleep(Duration.millis(15)),
      };
      const read = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(1000000n),
          request: () =>
            new Request(origin + "/p/project", {
              method: "POST",
              headers: { "Cf-Access-Jwt-Assertion": "local" },
              signal: controller.signal,
              body: new ReadableStream<Uint8Array>(
                {
                  cancel() {
                    started = true;
                    return execute(
                      Effect.sync(() => {
                        closed = true;
                      }).pipe(Effect.delay("60 millis")),
                    );
                  },
                },
                { highWaterMark: 0 },
              ),
            }),
          post: (input) =>
            Effect.suspend(() => {
              if (mode === "clone") return gate(input.clone(), env);
              if (mode === "abort") controller.abort();
              else delayed = true;
              return gate(input, env);
            }),
        },
      });
      expect(
        (yield* Effect.flip(
          read.pipe(Effect.provideService(Clock.Clock, clock)),
        )).phase,
      ).toBe("access");
      expect(verified).toBe(false);
      expect(started).toBe(true);
      expect(closed).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);
