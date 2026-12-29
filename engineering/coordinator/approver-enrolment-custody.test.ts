import { expect, test } from "bun:test";

import { Effect, Layer, Option, Schema } from "effect";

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
import { enrolApprover } from "./approver-enrolment.ts";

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
            insertIfCurrent(expected, receipt, guard) {
              return host.insertIfCurrent(expected, receipt, () =>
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
