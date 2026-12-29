import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Deferred, Effect, Fiber, Layer, Schema } from "effect";

import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import {
  fresh,
  load,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import {
  enrolmentSlot,
  handoff,
  retained,
} from "../../tests/provision-owner-fixture.ts";
import { superviseChild, setup } from "./approver-enrolment-fixture.ts";
import {
  inject,
  interruptEnrolment,
} from "./approver-enrolment-process-helpers.ts";
import { enrolApprover, EnrolmentReceipt } from "./approver-enrolment.ts";

test.each([
  "timeout",
  "timeout overlap",
  "timeout overlap deleted",
  "timeout overlap edited",
  "timeout overlap closed",
  "timeout overlap transaction",
  "timeout deleted",
  "timeout edited",
  "rollback",
  "control",
])(
  "a replay cannot re-admit restored readiness or an older compared clock (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, now, clock, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { visitor, receipts } = yield* handoff(db, original);
          const session = yield* custody.resume(db, receipts);
          const host = session.hostFor(db);
          const timeout = fault.startsWith("timeout");
          const verified = yield* Deferred.make<void>();
          yield* clock.adjust(2000);
          const replay = yield* enrolApprover(
            {
              ...host,
              verify: (...args) =>
                host.verify(...args).pipe(
                  Effect.tap(() => Deferred.succeed(verified, undefined)),
                  Effect.tap(() => (timeout ? Effect.never : Effect.void)),
                ),
            },
            session.confirm(),
          ).pipe(
            Effect.provideContext(yield* Layer.build(visitor)),
            at,
            Effect.flip,
            Effect.forkChild,
          );
          yield* Deferred.await(verified);
          const originalReceipt = enrolmentSlot(db);
          ok(originalReceipt);
          if (fault.startsWith("timeout overlap")) {
            expect(() => readReady(db)).toThrow();
            expect(db.admitted()).toBe(false);
            expect(db.query("SELECT id FROM quarantine").get()).toBeNull();
          }
          if (fault.endsWith("deleted")) inject(db, "DELETE FROM enrolment");
          if (fault.endsWith("edited"))
            inject(
              db,
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
          const ambient = fault === "timeout overlap transaction";
          if (fault === "timeout overlap closed" || ambient) {
            if (ambient) db.run("BEGIN IMMEDIATE");
            db.close();
            using replacement = custody.attach();
            expect(replacement.admitted()).toBe(false);
            expect(() => replacement.run("DELETE FROM enrolment")).toThrow();
            const atClose = replacement
              .query("SELECT id FROM quarantine")
              .get();
            inject(replacement, "DELETE FROM quarantine");
            inject(replacement, "DELETE FROM enrolment");
            yield* clock.adjust(10_000);
            expect((yield* Fiber.join(replay)).status).toBe(503);
            expect(atClose).toEqual(ambient ? null : { id: 1 });
            expect(
              replacement.query("SELECT id FROM quarantine").get(),
            ).toBeNull();
            expect(() => readReady(replacement)).toThrow();
            return;
          }
          if (timeout) yield* clock.adjust(10_000);
          expect((yield* Fiber.join(replay)).status).toBe(timeout ? 503 : 409);
          if (timeout) {
            expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
              ready: 0,
            });
            expect(db.query("SELECT id FROM quarantine").get()).toEqual(
              fault === "timeout" || fault === "timeout overlap"
                ? null
                : { id: 1 },
            );
            inject(db, "INSERT OR REPLACE INTO enrolment VALUES(1,?)", [
              originalReceipt,
            ]);
            inject(db, "UPDATE dispatch_ready SET ready=1");
            expect(db.admitted()).toBe(false);
          } else {
            expect(load(db).control.invitation?.greatestSecond).toBe(
              InvitationWatermark.make(now + 7),
            );
            if (fault === "rollback")
              inject(db, "UPDATE installation SET greatest=?", [now + 5]);
          }
        }
        using reopened = custody.attach();
        if (fault === "control") retained(readReady(reopened), original);
        else expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["previous", "current"])(
  "a stale session cannot arm cleanup on a successor writer (%s connection)",
  (target) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using previous = custody.attach();
        const prior = yield* handoff(previous, original);
        const stale = yield* custody.resume(previous, prior.receipts);
        previous.close();
        using current = custody.attach();
        const { visitor, receipts } = yield* handoff(current, original);
        inject(current, "DELETE FROM enrolment");
        const replay = enrolApprover(
          stale.hostFor(
            target === "previous" ? previous : current,
            undefined,
            receipts,
          ),
          stale.confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(visitor)), at);
        expect((yield* Effect.flip(replay)).status).toBe(503);
        expect(current.admitted()).toBe(true);
        expect(current.query("SELECT id FROM quarantine").get()).toBeNull();
        // Only a new inspection by the successor may detect this fault.
        expect(() => readReady(current)).toThrow();
        expect(current.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["overlap", "after refusal", "closed"])(
  "the supervisor stops before returning a replay result (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using db = custody.attach();
        const { visitor, receipts } = yield* handoff(db, original);
        const session = yield* custody.resume(db, receipts);
        const host = session.hostFor(db);
        const receipt = enrolmentSlot(db);
        ok(receipt);
        let observed = false;
        const overlap = Effect.sync(() => {
          if (fault !== "overlap") return;
          expect(() => readReady(db)).toThrow();
          expect(db.admitted()).toBe(false);
          expect(db.query("SELECT id FROM quarantine").get()).toBeNull();
          observed = true;
        });
        const afterRefusal = (denial: unknown) =>
          Effect.sync(() => {
            if (fault === "overlap") return;
            ok(denial instanceof Response && denial.status === 409);
            expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
              ready: 1,
            });
            if (fault === "closed") db.close();
            else inject(db, "DELETE FROM enrolment");
            observed = true;
          });
        const replay = enrolApprover(
          {
            ...host,
            verify: (...args) =>
              host.verify(...args).pipe(Effect.tap(() => overlap)),
            exclusive: (effect) =>
              host.exclusive(effect.pipe(Effect.tapError(afterRefusal))),
          },
          session.confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(visitor)), at);
        expect((yield* Effect.flip(replay)).status).toBe(503);
        expect(observed).toBe(true);
        expect(db.admitted()).toBe(false);
        db.close();
        using next = custody.attach();
        expect(next.admitted()).toBe(false);
        expect(enrolmentSlot(next)).toBe(
          fault === "after refusal" ? undefined : receipt,
        );
        expect(next.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
        expect(next.query("SELECT ready FROM dispatch_ready").get()).toEqual({
          ready: 0,
        });
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["inventory", "clock", "failed quarantine"])(
  "an expiring replay checks its receipt at admission and before restoring readiness (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, now, clock, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { reader, visitor, receipts } = yield* handoff(db, original);
          const { hostFor, signIn, confirm } = yield* custody.resume(
            db,
            receipts,
          );
          const host = hostFor(db);
          const accepted = host.recorded();
          ok(accepted);
          const bytes = yield* Schema.encodeEffect(
            Schema.fromJsonString(EnrolmentReceipt),
          )(accepted);
          let prepared = false;
          const replay = enrolApprover(
            {
              ...host,
              prepareReceipt(...args) {
                prepared = true;
                host.prepareReceipt(...args);
              },
            },
            confirm(yield* signIn({ exp: now + 6 })),
          ).pipe(
            Effect.provideService(InstallationReader, {
              ...reader,
              read: (input) =>
                reader.read(input).pipe(
                  Effect.tap(() => {
                    // Corrupt one plausible time either before dispatch
                    // admission or after the final clock update inside it.
                    const edit = `UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',${now + 3})`;
                    if (fault === "failed quarantine")
                      inject(
                        db,
                        "CREATE TRIGGER lose_marker BEFORE INSERT ON quarantine BEGIN SELECT RAISE(FAIL,'blocked'); END",
                      );
                    if (fault === "inventory") inject(db, edit);
                    else
                      inject(
                        db,
                        `CREATE TRIGGER alter_receipt AFTER UPDATE OF greatest ON installation BEGIN ${edit}; END`,
                      );
                    return clock.adjust(2000);
                  }),
                ),
            }),
            Effect.provideContext(yield* Layer.build(visitor)),
            at,
          );
          expect((yield* Effect.flip(replay)).status).toBe(503);
          expect(prepared).toBe(false);
          expect(enrolmentSlot(db)).not.toBe(bytes);
          expect(load(db).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + (fault === "inventory" ? 5 : 7)),
          );
          const marker = db.query("SELECT id FROM quarantine").get();
          expect(marker).toEqual(
            fault === "failed quarantine" ? null : { id: 1 },
          );
          inject(db, "UPDATE enrolment SET data=?", [bytes]);
          if (fault === "failed quarantine")
            inject(db, "UPDATE dispatch_ready SET ready=1");
          expect(db.admitted()).toBe(false);
        }
        using reopened = custody.attach();
        expect(() => readReady(reopened)).toThrow();
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({
          ready: Number(fault === "failed quarantine"),
        });
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual(
          fault === "failed quarantine" ? null : { id: 1 },
        );
        const { receipts } = yield* handoff(reopened, original);
        const restart = yield* Effect.exit(custody.resume(reopened, receipts));
        expect(restart._tag).toBe("Failure");
        expect(reopened.admitted()).toBe(false);
      }).pipe(Effect.scoped),
    ),
  30_000,
);
