import { expect, test } from "bun:test";

import { Deferred, Effect, Fiber, Layer, Option, Schema } from "effect";

import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import { VerificationPin } from "../../src/hosts/verify-installation.ts";
import { atClaimDispatch } from "../../tests/first-owner-fixture.ts";
import {
  fresh,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import { handoff } from "../../tests/provision-owner-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import { enrolApprover, EnrolmentReceipt } from "./approver-enrolment.ts";

test("a contradiction after initial custody quarantines the retained claim across restoration and restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of ["owner", "inventory", "lock"]) {
        using db = fresh();
        const {
          now,
          host,
          hostFor,
          visitor,
          original,
          reader,
          confirm,
          at,
          run,
        } = yield* setup(db);
        const change = (boundAt: number) =>
          db.run(
            "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
            [boundAt],
          );
        const attempt = enrolApprover(
          {
            ...host,
            verify: (...args) =>
              host.verify(...args).pipe(
                Effect.map((actor) => ({
                  ...actor,
                  sessionActiveAt(sample) {
                    if (stage === "owner") change(now - 1);
                    return actor.sessionActiveAt(sample);
                  },
                })),
              ),
            insertIfCurrent(...args) {
              if (stage === "lock") change(now - 1);
              return host.insertIfCurrent(...args);
            },
          },
          confirm(),
        ).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read(input) {
              if (stage === "inventory") change(now - 1);
              return reader.read(input);
            },
          }),
          Effect.provideContext(visitor),
          at,
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(db.query("SELECT id FROM quarantine").get()).toBeTruthy();
        expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
          ready: 0,
        });
        change(now);
        expect((yield* Effect.flip(run())).status).toBe(503);
        using restarted = db.reopen();
        const resumed = yield* handoff(restarted, original);
        const retry = enrolApprover(
          hostFor(restarted, undefined, resumed.receipts),
          confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
        expect((yield* Effect.flip(retry)).status).toBe(503);
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a writer retaining only the pending invitation cannot confirm after restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { pending, hostFor, confirm, at } = yield* setup(db);
      using restarted = db.reopen();
      const old = yield* handoff(restarted, pending);
      const attempt = enrolApprover(
        hostFor(restarted, undefined, old.receipts),
        confirm(),
      ).pipe(Effect.provideContext(yield* Layer.build(old.visitor)), at);
      const before = readReady(restarted);
      expect((yield* Effect.flip(attempt)).status).toBe(503);
      expect(readReady(restarted)).toEqual(before);
      expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("a changed or unavailable Platform pin still retains expiry under the write lock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const unavailable of [false, true]) {
        using db = fresh();
        const { now, clock, host, visitor, confirm, run } = yield* setup(db);
        const pin = yield* Schema.decodeUnknownEffect(VerificationPin)(
          host.platformPin(),
        );
        const attempt = enrolApprover(
          {
            ...host,
            platformPin() {
              if (!db.inTransaction) return host.platformPin();
              if (unavailable) throw new Error("pin unavailable");
              return { ...pin, epoch: pin.epoch + 1 };
            },
            // A writer swallowing guard exceptions cannot turn uncertainty
            // into a definite refusal.
            insertIfCurrent(receipt, guard) {
              return host.insertIfCurrent(receipt, () =>
                Option.getOrElse(Option.liftThrowable(guard)(), () => false),
              );
            },
          },
          confirm(),
        ).pipe(
          Effect.provideContext(visitor),
          atClaimDispatch(
            clock,
            now + 5,
            () => now + (db.inTransaction ? 90 : 5),
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(
          unavailable ? 503 : 409,
        );
        expect(readReady(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + 90),
        );
        expect((yield* Effect.flip(run())).status).toBe(409);
        expect(host.recorded()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a failed readiness write cannot lose a verified expiry before clock entry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, clock, run, host, confirm, signIn, original, hostFor, at } =
        yield* setup(db);
      const expired = confirm(yield* signIn({ exp: now + 90 }));
      yield* clock.setTime((now + 90) * 1000);
      db.run(`CREATE TEMP TRIGGER ignore_stop BEFORE UPDATE OF ready ON dispatch_ready
        WHEN NEW.ready=0 BEGIN SELECT RAISE(IGNORE); END`);
      expect((yield* Effect.flip(run(expired))).status).toBe(503);
      expect(host.recorded).toThrow();
      using restarted = db.reopen();
      expect(restarted.query("SELECT id FROM quarantine").get()).toBeTruthy();
      yield* clock.setTime((now + 5) * 1000);
      const resumed = yield* handoff(restarted, original);
      const retry = enrolApprover(
        hostFor(restarted, undefined, resumed.receipts),
        expired,
      ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
      expect((yield* Effect.flip(retry)).status).toBe(503);
      expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("failed admission after Access or inventory quarantines the journal across restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of ["Access", "inventory"]) {
        using db = fresh();
        const { now, host, hostFor, confirm, reader, visitor, original, at } =
          yield* setup(db);
        // Reject even the fallback readiness clear. The independent
        // quarantine marker must survive removal of this temporary fault.
        const reject = Effect.sync(() => {
          db.run(`CREATE TEMP TRIGGER reject_stop BEFORE UPDATE OF ready ON dispatch_ready
            WHEN NEW.ready=0 BEGIN SELECT RAISE(ABORT, 'stop failed'); END`);
        });
        let inspected = false;
        const attempt = enrolApprover(
          {
            ...host,
            verify: (...args) =>
              host
                .verify(...args)
                .pipe(
                  Effect.tap(() => (stage === "Access" ? reject : Effect.void)),
                ),
          },
          confirm(),
        ).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read: (input) =>
              reader.read(input).pipe(
                Effect.tap(() => {
                  inspected = true;
                  return reject;
                }),
              ),
          }),
          Effect.provideContext(visitor),
          at,
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(inspected).toBe(stage === "inventory");
        expect(host.recorded).toThrow();
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT greatest FROM installation").get(),
        ).toEqual({ greatest: now + 5 });
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 1 });
        expect(restarted.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
        const resumed = yield* handoff(restarted, original);
        const retry = enrolApprover(
          hostFor(restarted, undefined, resumed.receipts),
          confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
        expect((yield* Effect.flip(retry)).status).toBe(503);
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

const encodeReceipt = Schema.encodeOption(
  Schema.fromJsonString(EnrolmentReceipt),
);

test.each(["before guard", "after refusal"])(
  "an unapproved insert %s cannot become a recoverable receipt",
  (stage) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { host, visitor, confirm, clock, now, recorded } =
          yield* setup(db);
        let refused = false;
        const attempt = enrolApprover(
          {
            ...host,
            insertIfCurrent(receipt, guard) {
              const insert = () =>
                db.run("INSERT INTO enrolment VALUES(1,?)", [
                  Option.getOrThrow(encodeReceipt(receipt)),
                ]);
              const result = host.insertIfCurrent(receipt, () => {
                if (stage === "before guard") insert();
                const passed = guard();
                refused = !passed;
                return passed;
              });
              if (stage === "after refusal") insert();
              return result;
            },
          },
          confirm(),
        ).pipe(
          Effect.provideContext(visitor),
          atClaimDispatch(
            clock,
            now + 5,
            () => now + (db.inTransaction ? 90 : 5),
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(refused).toBe(true);
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(() => recorded(restarted)).toThrow();
        // A write outside the transaction cannot be rolled back.
        expect(restarted.query("SELECT id FROM enrolment").get()).toEqual(
          stage === "before guard" ? null : { id: 1 },
        );
      }).pipe(Effect.scoped),
    ),
);

test("a writer cannot pass off an identical saved receipt as a fresh insertion", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, original, hostFor, confirm, at } = yield* setup(db);
      const accepted = yield* run();
      using restarted = db.reopen();
      const resumed = yield* handoff(restarted, original);
      const host = hostFor(restarted, undefined, resumed.receipts);
      let guarded = false;
      const replay = enrolApprover(
        {
          ...host,
          insertIfCurrent(receipt, guard) {
            expect(receipt).toEqual(accepted);
            return resumed.receipts.commit(
              restarted,
              () => {
                guarded = true;
                return guard();
              },
              Option.getOrThrow(encodeReceipt(receipt)),
            );
          },
        },
        confirm(),
      ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
      expect((yield* Effect.flip(replay)).status).toBe(409);
      expect(guarded).toBe(false);
      expect(host.recorded()).toEqual(accepted);
    }).pipe(Effect.scoped),
  ));

test.each(["defect", "interrupted", "conflict"] as const)(
  "inventory %s cannot allow a rolled-back retry",
  (failure) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const {
          now,
          clock,
          reader,
          host,
          confirm,
          signIn,
          original,
          visitor,
          at,
          hostFor,
        } = yield* setup(db);
        // The conflicting inventory is the only reason to refuse its valid
        // session. The interrupted and defective reads cross expiry.
        const token = yield* signIn({
          exp: now + (failure === "conflict" ? 60 : 6),
        });
        const entered = yield* Deferred.make<void>();
        const attempt = enrolApprover(host, confirm(token)).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read: () =>
              Effect.gen(function* () {
                yield* clock.adjust(2000);
                yield* Deferred.succeed(entered, undefined);
                if (failure === "defect")
                  return yield* Effect.die("inventory unavailable");
                if (failure === "interrupted") return yield* Effect.never;
                return {
                  ...original.inventory,
                  resources: { ...original.inventory.resources, ingress: null },
                };
              }),
          }),
          Effect.provideContext(visitor),
          at,
          Effect.flip,
        );
        const task = yield* Effect.forkChild(attempt);
        yield* Deferred.await(entered);
        if (failure === "interrupted") yield* Fiber.interrupt(task);
        else
          expect((yield* Fiber.join(task)).status).toBe(
            failure === "defect" ? 503 : 409,
          );
        yield* clock.setTime((now + 5) * 1000);
        using restarted = db.reopen();
        const resumed = yield* handoff(restarted, original);
        const retry = enrolApprover(
          hostFor(restarted, undefined, resumed.receipts),
          confirm(token),
        ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
        if (failure === "conflict")
          expect(readReady(restarted).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + 7),
          );
        else expect(() => readReady(restarted)).toThrow();
        expect((yield* Effect.flip(retry)).status).toBe(
          failure === "conflict" ? 409 : 503,
        );
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      }).pipe(Effect.scoped),
    ),
);

test("expiry between a passed guard and the journal insert cannot commit the receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, clock, host, visitor, confirm, recorded } = yield* setup(db);
      let passed = false;
      const attempt = enrolApprover(
        {
          ...host,
          insertIfCurrent(receipt, guard) {
            return host.insertIfCurrent(receipt, () => {
              passed = guard();
              return passed;
            });
          },
        },
        confirm(),
      ).pipe(
        Effect.provideContext(visitor),
        atClaimDispatch(
          clock,
          now + 5,
          () => now + (passed && db.inTransaction ? 90 : 5),
        ),
      );
      expect((yield* Effect.flip(attempt)).status).toBe(503);
      expect(passed).toBe(true);
      using restarted = db.reopen();
      expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      expect(() => recorded(restarted)).toThrow();
    }).pipe(Effect.scoped),
  ));

test.each([
  "lost reply",
  "false",
  "repeat then return",
  "repeat then throw",
] as const)(
  "only an ordinary lost reply permits independent recovery after commit (%s)",
  (outcome) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, host, recorded, hostFor, original, at, confirm } =
          yield* setup(db);
        let committed = false;
        let repeated: boolean | undefined;
        const attempt = run(undefined, {
          insertIfCurrent(receipt, guard) {
            committed = host.insertIfCurrent(receipt, guard);
            if (outcome === "false") return false;
            if (outcome !== "lost reply") repeated = guard();
            if (outcome === "repeat then return") return committed;
            throw new Error("reply unavailable");
          },
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(committed).toBe(true);
        const lost = outcome === "lost reply";
        expect(repeated).toBe(outcome.startsWith("repeat") ? false : undefined);
        using restarted = db.reopen();
        const slot = () =>
          restarted.query("SELECT data FROM enrolment WHERE id=1").get();
        const before = slot();
        expect(before).toBeTruthy();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: Number(lost) });
        if (lost) expect(recorded(restarted)?.action).toBe("EnrolApprover");
        else expect(() => recorded(restarted)).toThrow();
        const resumed = yield* handoff(restarted, original);
        const retry = enrolApprover(
          hostFor(restarted, undefined, resumed.receipts),
          confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
        expect((yield* Effect.flip(retry)).status).toBe(lost ? 409 : 503);
        expect(slot()).toEqual(before);
      }).pipe(Effect.scoped),
    ),
);

test("a guard retained past the synchronous writer refuses without changing a committed decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { host, run, recorded } = yield* setup(db);
      let retainedGuard: () => boolean = () => {
        throw new Error("writer was not called");
      };
      const receipt = yield* run(undefined, {
        insertIfCurrent(proposed, guard) {
          retainedGuard = guard;
          return host.insertIfCurrent(proposed, guard);
        },
      });
      const before = readReady(db);
      expect(retainedGuard()).toBe(false);
      expect(readReady(db)).toEqual(before);
      expect(recorded(db)).toEqual(receipt);
    }).pipe(Effect.scoped),
  ));

test("refreshing the writer's inputs after revocation cannot replace the reviewed rules", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { registration, host, run, recorded } = yield* setup(db);
      let attempted = false;
      const attempt = run(undefined, {
        insertIfCurrent(receipt, guard) {
          attempted = true;
          const revoked = [registration.nomination.nominee];
          Object.assign(registration.rules, { revoked });
          // An in-place refresh of writer input cannot supply reviewed rules.
          Object.assign(receipt, { rules: registration.rules });
          return host.insertIfCurrent(receipt, guard);
        },
      });
      expect((yield* Effect.flip(attempt)).status).toBe(409);
      expect(attempted).toBe(true);
      using restarted = db.reopen();
      expect(recorded(restarted)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("the guard compares nested policy in the live registration under the write lock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { registration, host, run, recorded } = yield* setup(db);
      let locked = false;
      const attempt = run(undefined, {
        insertIfCurrent(receipt, guard) {
          return host.insertIfCurrent(receipt, () => {
            locked = db.inTransaction;
            Object.assign(registration.rules.policy, { verifiers: [] });
            return guard();
          });
        },
      });
      expect((yield* Effect.flip(attempt)).status).toBe(409);
      expect(locked).toBe(true);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test.each(["throw", "swallow"])(
  "a receipt writer cannot borrow a caller's transaction and report a durable commit (%s)",
  (mode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { host, run, recorded } = yield* setup(db);
        let guarded = false;
        let entered = false;
        const attempt = run(undefined, {
          insertIfCurrent(receipt, guard) {
            db.run("BEGIN IMMEDIATE");
            entered = db.inTransaction;
            try {
              return host.insertIfCurrent(receipt, () => {
                guarded = true;
                return guard();
              });
            } catch (error) {
              if (mode === "swallow") return false;
              throw error;
            } finally {
              db.run("ROLLBACK");
            }
          },
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(entered).toBe(true);
        expect(guarded).toBe(false);
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        expect(() => recorded(restarted)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each(["repeat", "revocation", "pin"] as const)(
  "a post-guard %s rolls back before the writer can acknowledge the transaction",
  (change) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, host, registration, recorded } = yield* setup(db);
        const pin = yield* Schema.decodeUnknownEffect(VerificationPin)(
          host.platformPin(),
        );
        let passed = false;
        let repeated: boolean | undefined;
        let committed: unknown;
        const attempt = run(undefined, {
          platformPin: () =>
            change === "pin" && passed ? { ...pin, epoch: pin.epoch + 1 } : pin,
          insertIfCurrent(receipt, guard) {
            try {
              return host.insertIfCurrent(receipt, () => {
                passed = guard();
                if (change === "repeat") repeated = guard();
                if (change === "revocation")
                  Object.assign(registration.rules, {
                    revoked: [registration.nomination.nominee],
                  });
                return passed;
              });
            } finally {
              // Observe the durable result before the handler's outer cleanup.
              committed = db
                .query(
                  "SELECT ready, (SELECT count(*) FROM enrolment) AS receipts FROM dispatch_ready",
                )
                .get();
            }
          },
        });
        const outcome = yield* Effect.flip(attempt);
        expect(passed).toBe(true);
        if (change === "repeat") expect(repeated).toBe(false);
        expect(committed).toEqual({ ready: 0, receipts: 0 });
        expect(outcome.status).toBe(503);
        using restarted = db.reopen();
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        expect(restarted.query("SELECT id FROM quarantine").get()).toBeTruthy();
        expect(() => recorded(restarted)).toThrow();
      }).pipe(Effect.scoped),
    ),
);

test.each(["ambient", "closed"])(
  "a guard repeated after commit withdraws admission immediately (%s connection)",
  (connection) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, host, recorded } = yield* setup(db);
        let committed = false;
        let repeated: boolean | undefined;
        let admitted = true;
        const attempt = run(undefined, {
          insertIfCurrent(receipt, guard) {
            committed = host.insertIfCurrent(receipt, guard);
            if (connection === "ambient") db.run("BEGIN IMMEDIATE");
            else db.close();
            repeated = guard();
            admitted = db.admitted();
            throw new Error("reply lost");
          },
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(committed).toBe(true);
        expect(repeated).toBe(false);
        expect(admitted).toBe(false);
        using restarted = db.reopen();
        expect(restarted.admitted()).toBe(false);
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeTruthy();
        expect(() => recorded(restarted)).toThrow();
      }).pipe(Effect.scoped),
    ),
);
