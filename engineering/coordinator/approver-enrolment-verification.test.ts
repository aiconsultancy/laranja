import { expect, test } from "bun:test";

import { Clock, Effect, Layer, Option } from "effect";

import { fresh } from "../../tests/provision-installation-fixture.ts";
import { handoff } from "../../tests/provision-owner-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import { enrolApprover } from "./approver-enrolment.ts";

const stopped = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  {
    now,
    original,
    hostFor,
    confirm,
    at,
  }: Effect.Success<ReturnType<typeof setup>>,
) {
  using restarted = db.reopen();
  expect(restarted.query("SELECT ready FROM dispatch_ready").get()).toEqual({
    ready: 0,
  });
  expect(restarted.query("SELECT greatest FROM installation").get()).toEqual({
    greatest: now,
  });
  const resumed = yield* handoff(restarted, original);
  const retry = enrolApprover(
    hostFor(restarted, undefined, resumed.receipts),
    confirm(),
  ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
  expect((yield* Effect.flip(retry)).status).toBe(503);
  expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
});

for (const fault of ["getter", "coercion", "invalid", "throw"])
  test(
    "a verification clock fault survives a wrapper returning 403 and a restart (" +
      fault +
      ")",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const index of fault === "getter" ? [0] : [0, 1]) {
            using db = fresh();
            const fixture = yield* setup(db);
            const { clock, host, now, visitor, confirm } = fixture;
            const valid = (now + 5) * 1000;
            let reads = 0;
            let coerced = false;
            const source: Clock.Clock = {
              get currentTimeMillis() {
                if (fault === "getter") throw new Error("clock access");
                return Effect.sync(() => {
                  if (reads++ !== index) return valid;
                  if (fault === "throw") throw new Error("wall clock");
                  if (fault === "invalid") return NaN;
                  const sample = { value: valid };
                  Object.assign(sample, {
                    value: {
                      valueOf() {
                        coerced = true;
                        return valid;
                      },
                    },
                  });
                  return sample.value;
                });
              },
              currentTimeMillisUnsafe: () => valid,
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (duration) => clock.sleep(duration),
            };
            const attempt = enrolApprover(
              {
                ...host,
                verify: (...args) =>
                  host
                    .verify(...args)
                    .pipe(
                      Effect.catchDefect(() =>
                        Effect.fail(new Response(null, { status: 403 })),
                      ),
                    ),
              },
              confirm(),
            ).pipe(
              Effect.provideContext(visitor),
              Effect.provideService(Clock.Clock, source),
            );
            expect((yield* Effect.flip(attempt)).status).toBe(503);
            expect(coerced).toBe(false);
            yield* stopped(db, fixture);
          }
        }).pipe(Effect.scoped),
      ),
  );

test("a caught duplicate or mismatched callback cannot be repaired by a valid attestation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const duplicate of [false, true]) {
        using db = fresh();
        const fixture = yield* setup(db);
        const { run, host } = fixture;
        let caught = false;
        const attempt = run(undefined, {
          verify: (policy, request, attest) =>
            host.verify(policy, request, (before, after) => {
              if (duplicate) attest?.(before, after);
              const result = Option.liftThrowable(() =>
                attest?.(before, duplicate ? after : after + 1),
              )();
              caught = Option.isNone(result);
              if (!duplicate) attest?.(before, after);
            }),
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(caught).toBe(true);
        yield* stopped(db, fixture);
      }
    }).pipe(Effect.scoped),
  ));

test("span timing cannot access a clock member outside the durable stop", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, host, visitor, confirm } = yield* setup(db);
      let outside = false;
      const source: Clock.Clock = {
        currentTimeMillis: clock.currentTimeMillis,
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        currentTimeNanos: clock.currentTimeNanos,
        get currentTimeNanosUnsafe() {
          if (db.query("SELECT id FROM dispatch_ready WHERE ready=1").get()) {
            outside = true;
            throw new Error("clock access before admission");
          }
          return () => clock.currentTimeNanosUnsafe();
        },
        monotonicTimeNanos: clock.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
        sleep: (duration) => clock.sleep(duration),
      };
      const receipt = yield* enrolApprover(host, confirm()).pipe(
        Effect.provideContext(visitor),
        Effect.withTracerTiming(true),
        Effect.provideService(Clock.Clock, source),
      );
      expect(outside).toBe(false);
      expect(receipt.action).toBe("EnrolApprover");
    }).pipe(Effect.scoped),
  ));
