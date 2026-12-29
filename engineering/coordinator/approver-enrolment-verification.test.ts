import { expect, test } from "bun:test";

import { Clock, Effect, Layer, Option, Schema } from "effect";

import { Policy } from "../../src/hosts/access.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import { fresh } from "../../tests/provision-installation-fixture.ts";
import { enrolmentSlot, handoff } from "../../tests/provision-owner-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import { enrolApprover, EnrolmentReceipt } from "./approver-enrolment.ts";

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

test("tracked Access attests exactly its two millisecond reads on signed acceptance and refusal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { registration, host, now, clock, confirm, signIn } =
        yield* setup(db);
      const policy = yield* Schema.decodeEffect(Policy)(
        registration.rules.policy,
      );
      const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
        policy,
      );
      const unexpected = (): never => {
        throw new Error("unexpected wall read");
      };
      for (const claims of [{}, { exp: now + 5 }, { nbf: now + 7 }]) {
        const input = confirm(yield* signIn(claims));
        let reads = 0;
        const pairs: number[][] = [];
        const decision = yield* host
          .verify(raw, input, (before, after) => {
            pairs.push([before, after]);
          })
          .pipe(
            Effect.withTracerTiming(false),
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: Effect.sync(() => (now + 5 + reads++) * 1000),
              currentTimeMillisUnsafe: unexpected,
              currentTimeNanos: Effect.sync(unexpected),
              currentTimeNanosUnsafe: unexpected,
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (duration) => clock.sleep(duration),
            }),
            Effect.result,
          );
        expect(decision._tag).toBe(
          "exp" in claims || "nbf" in claims ? "Failure" : "Success",
        );
        expect(reads).toBe(2);
        expect(pairs).toEqual([[(now + 5) * 1000, (now + 6) * 1000]]);
      }
    }).pipe(Effect.scoped),
  ));

const extraReads: Record<string, Effect.Effect<unknown>> = {
  currentTimeMillisUnsafe: Clock.clockWith((clock) =>
    Effect.sync(() => clock.currentTimeMillisUnsafe()),
  ),
  currentTimeNanosUnsafe: Clock.clockWith((clock) =>
    Effect.sync(() => clock.currentTimeNanosUnsafe()),
  ),
  currentTimeNanos: Clock.currentTimeNanos,
  currentTimeMillis: Clock.currentTimeMillis,
};

for (const [name, read] of Object.entries(extraReads))
  test(
    "an unattested wall read cannot conceal expiry on rollback (" + name + ")",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const fixture = yield* setup(db);
          const { now, host, clock, confirm, visitor } = fixture;
          let expired = false;
          let refused = false;
          const samples: number[] = [];
          const millis = () => {
            const value = (now + (expired ? 95 : 5)) * 1000;
            samples.push(value);
            return value;
          };
          const nanos = () => BigInt(millis()) * 1_000_000n;
          const source: Clock.Clock = {
            currentTimeMillis: Effect.sync(millis),
            currentTimeMillisUnsafe: millis,
            currentTimeNanos: Effect.sync(nanos),
            currentTimeNanosUnsafe: nanos,
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
          };
          // A forwarding adapter swallows the clock refusal and returns
          // the valid actor. Only the operator can keep admission closed.
          const afterAttestation = Effect.gen(function* () {
            expired = true;
            refused = (yield* Effect.exit(read))._tag === "Failure";
            expired = false;
          });
          const attempt = enrolApprover(
            {
              ...host,
              verify: (...args) =>
                host.verify(...args).pipe(Effect.tap(() => afterAttestation)),
            },
            confirm(),
          ).pipe(
            Effect.provideContext(visitor),
            Effect.provideService(Clock.Clock, source),
            Effect.withTracerTiming(true),
          );
          expect((yield* Effect.flip(attempt)).status).toBe(503);
          expect(refused).toBe(true);
          expect(samples).toEqual([(now + 5) * 1000, (now + 5) * 1000]);
          yield* stopped(db, fixture);
        }).pipe(Effect.scoped),
      ),
  );

test.each(["advance", "commit"])(
  "verification cannot retain a signed expiry inside an ambient transaction (%s)",
  (point) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { host, now, run, signIn, confirm } = yield* setup(db);
        const expired = confirm(yield* signIn({ exp: now + 5 }));
        let opened = false;
        const open = () => {
          if (!opened) db.run("BEGIN IMMEDIATE");
          opened = true;
        };
        const attempt = run(expired, {
          beginVerification(...args) {
            const session = host.beginVerification(...args);
            return {
              advance(second) {
                if (point === "advance") open();
                return session.advance(second);
              },
              commit() {
                if (point === "commit") open();
                session.commit();
              },
            };
          },
        });
        const result = yield* Effect.flip(attempt);
        expect(opened).toBe(true);
        if (db.inTransaction) db.run("COMMIT");
        using reopened = db.reopen();
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(
          reopened.query("SELECT greatest FROM installation").get(),
        ).toEqual({
          greatest: point === "advance" ? now : now + 5,
        });
        expect(result.status).toBe(503);
        expect(reopened.query("SELECT id FROM enrolment").get()).toBeNull();
      }).pipe(Effect.scoped),
    ),
);

test.each(["unprepared", "deleted", "edited"])(
  "historical custody quarantines a matching nomination when the receipt is %s",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const {
          host,
          recorded,
          now,
          clock,
          run,
          registration,
          confirm,
          signIn,
        } = yield* setup(db);
        if (fault === "unprepared") {
          const token = yield* signIn({ exp: now + 60 });
          yield* clock.setTime((now + 62) * 1000);
          expect((yield* Effect.flip(run(confirm(token)))).status).toBe(403);
          expect(host.recorded()).toBeNull();
          const receipt = yield* Schema.decodeEffect(EnrolmentReceipt)({
            action: "EnrolApprover",
            nomination: registration.nomination,
            authenticatedAt: now + 2,
            recordedAt: now + 5,
          });
          const bytes = yield* Schema.encodeEffect(
            Schema.fromJsonString(EnrolmentReceipt),
          )(receipt);
          db.run("INSERT INTO enrolment VALUES(1,?)", [bytes]);
        } else {
          expect(
            (yield* Effect.flip(run(undefined, { readback: () => null })))
              .status,
          ).toBe(503);
          expect(host.recorded()).toBeTruthy();
          if (fault === "deleted") db.run("DELETE FROM enrolment");
          else
            db.run(
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
        }
        expect(host.recorded).toThrow();
        using reopened = db.reopen();
        expect(reopened.query("SELECT id FROM quarantine").get()).toBeTruthy();
        expect(() => recorded(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each(["deleted", "edited", "unexpected"])(
  "the writer compares its locked slot with retained history after inspection (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { host, recorded, run, now, clock } = yield* setup(db);
        if (fault !== "unexpected") {
          yield* run();
          yield* clock.setTime((now + 6) * 1000);
        }
        const before = enrolmentSlot(db);
        const result = run(undefined, {
          prepareReceipt(receipt, guard, confirm) {
            if (fault === "unexpected")
              db.run("INSERT INTO enrolment VALUES(1,?)", [
                Option.getOrThrow(
                  Schema.encodeOption(Schema.fromJsonString(EnrolmentReceipt))(
                    receipt,
                  ),
                ),
              ]);
            else if (fault === "deleted") db.run("DELETE FROM enrolment");
            else
              db.run(
                "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
                [now + 3],
              );
            host.prepareReceipt(receipt, guard, confirm);
          },
        });
        expect((yield* Effect.flip(result)).status).toBe(503);
        expect(db.query("SELECT id FROM quarantine").get()).toBeTruthy();
        db.run("DELETE FROM enrolment");
        if (before !== undefined)
          db.run("INSERT INTO enrolment VALUES(1,?)", [before]);
        using reopened = db.reopen();
        expect(() => recorded(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each([
  "intact",
  "session",
  "grant",
  "inventory",
  "readiness",
  "unexpected",
])(
  "a refusal before preparation checks the retained receipt through readiness (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const {
          now,
          run,
          recorded,
          host,
          confirm,
          signIn,
          registration,
          reader,
          clock,
          visitor,
          at,
        } = yield* setup(db);
        const accepted = fault === "unexpected" ? null : yield* run();
        const original = enrolmentSlot(db);
        if (fault === "grant")
          Object.assign(registration.rules, {
            expiries: [
              {
                principal: registration.nomination.nominee,
                expires: (now + 6) * 1000,
              },
            ],
          });
        const token = yield* signIn({
          exp: now + (fault === "grant" || fault === "inventory" ? 60 : 6),
        });
        let inspected = false;
        let prepared = false;
        const replay = enrolApprover(
          {
            ...host,
            prepareReceipt(...args) {
              prepared = true;
              host.prepareReceipt(...args);
            },
          },
          confirm(token),
        ).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read: (input) =>
              reader.read(input).pipe(
                Effect.tap(() => {
                  inspected = true;
                  if (fault === "readiness") {
                    db.run(`CREATE TEMP TRIGGER lose_receipt AFTER UPDATE OF ready ON dispatch_ready
                    WHEN NEW.ready=1 BEGIN DELETE FROM enrolment; END`);
                  } else if (fault === "unexpected")
                    db.run("INSERT INTO enrolment VALUES(1,'unexpected')");
                  else if (fault !== "intact") db.run("DELETE FROM enrolment");
                  return clock.adjust(2000);
                }),
                Effect.map((result) => (fault === "inventory" ? null : result)),
              ),
          }),
          Effect.provideContext(visitor),
          at,
        );
        const refusal = yield* Effect.flip(replay);
        expect(inspected).toBe(true);
        expect(prepared).toBe(false);
        expect(refusal.status).toBe(fault === "intact" ? 409 : 503);
        expect(db.query("SELECT greatest FROM installation").get()).toEqual({
          greatest: now + 7,
        });
        if (fault === "intact") {
          expect(host.recorded()).toEqual(accepted);
          return;
        }
        if (fault === "readiness") expect(enrolmentSlot(db)).toBe(original);
        else if (original === undefined) db.run("DELETE FROM enrolment");
        else db.run("INSERT INTO enrolment VALUES(1,?)", [original]);
        using reopened = db.reopen();
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(reopened.query("SELECT id FROM quarantine").get()).toBeTruthy();
        expect(() => recorded(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each(["verification", "before inventory"])(
  "a time-only commit detects receipt loss (%s)",
  (stage) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, now, host, signIn, confirm } = yield* setup(db);
        yield* run();
        const token = yield* signIn({
          exp: now + (stage === "verification" ? 5 : 60),
        });
        let prepared = false;
        const replay = run(confirm(token), {
          beginVerification(...args) {
            const session = host.beginVerification(...args);
            return {
              ...session,
              commit() {
                if (stage === "verification") db.run("DELETE FROM enrolment");
                session.commit();
                if (stage === "before inventory")
                  db.run("DELETE FROM enrolment");
              },
            };
          },
          prepareReceipt(...args) {
            prepared = true;
            host.prepareReceipt(...args);
          },
        });
        const refusal = yield* Effect.flip(replay);
        expect(prepared).toBe(false);
        expect(refusal.status).toBe(503);
        using reopened = db.reopen();
        expect(reopened.query("SELECT id FROM quarantine").get()).toBeTruthy();
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
      }).pipe(Effect.scoped),
    ),
);
