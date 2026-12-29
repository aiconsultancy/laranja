import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Clock, Deferred, Effect, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  claimFirstOwner,
  firstOwnerStatus,
  InvitationWatermark,
  OwnerControl,
  OwnerRecord,
  operatorInvitationRecord,
  revokeFirstOwnerInvitation,
} from "../src/hosts/first-owner.ts";
import { InstallationReader } from "../src/hosts/installation.ts";
import { provisionInstallation } from "../src/hosts/provision-installation.ts";
import {
  InstallationVerifier,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { atClaimDispatch, request } from "./first-owner-fixture.ts";
import { target } from "./installation-fixture.ts";
import {
  fresh,
  initial,
  load,
  operator,
  readReady,
  save,
} from "./provision-installation-fixture.ts";
import type { InstallationJournal } from "./provision-journal.ts";
import { handoff } from "./provision-owner-fixture.ts";
import { sign } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

const install = Effect.fnUntraced(function* (db: InstallationJournal) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const clock = yield* TestClock.make();
  const at = Effect.provideService(Clock.Clock, clock);
  yield* clock.setTime((now - 60) * 1000);
  const provision = provisionInstallation(target, yield* initial).pipe(at);
  // Provisioning resumes after seeding. Its final clock is newer than the
  // opening second, so it supplies a meaningful floor for every handoff.
  const interrupted = operator(db, { stopAfter: "invite" });
  expect(
    (yield* Effect.flip(provision.pipe(Effect.provide(interrupted.layer))))
      .reason,
  ).toBe("evidence");
  yield* clock.setTime((now - 30) * 1000);
  yield* provision.pipe(Effect.provide(operator(db).layer));
  const original = readReady(db);
  const { invitation } = original.control;
  ok(invitation);
  const { reservation } = invitation;
  expect(invitation.record.state).toBe("pending");
  expect(invitation.greatestSecond).toBe(InvitationWatermark.make(now - 30));
  expect(invitation.greatestSecond).toBeGreaterThan(reservation.openedAt);
  yield* clock.setTime(now * 1000);
  const login = (age: number, subject = "owner") =>
    Effect.promise(() =>
      sign(subject, {
        email_verified: true,
        identity_provider_id: reservation.provider,
        auth_time: now - age,
        iat: now,
        exp: now + 3600,
      }),
    );
  const { expected } = observedInstallation(reservation, now * 1000);
  const probes = yield* Ref.make(0);
  const verify = (journal: InstallationJournal) => {
    // All other inputs are fixed. The only possible change is one
    // pending-to-terminal transition, persisted across reopen.
    const epoch = () =>
      load(journal).control.invitation?.record.state === "pending" ? 1 : 2;
    return verifyInstallation(target).pipe(
      Effect.provideService(InstallationVerifier, {
        current: () => ({ ...expected, epoch: epoch() }),
        probe: (_, probeId) =>
          Effect.map(Clock.currentTimeMillis, (time) => ({
            ...observedInstallation(reservation, time).measurement,
            probeId,
            epoch: epoch(),
          })).pipe(Effect.tap(() => Ref.update(probes, (n) => n + 1))),
      }),
      at,
    );
  };
  return { original, now, clock, login, at, provision, verify, probes };
});

test("two signed claims share the installed invitation and only one survives a restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, now, login, at, provision, verify } =
        yield* install(db);
      const { reader, visitor } = yield* handoff(db, original);
      const asVisitor = Effect.provide(visitor);
      for (const subject of ["other", ""]) {
        const refused = yield* Effect.flip(
          claimFirstOwner(request(yield* login(1, subject))).pipe(
            asVisitor,
            at,
          ),
        );
        expect(refused.reason).toBe("denied");
      }
      expect(load(db)).toEqual(original);
      expect((yield* verify(db).pipe(asVisitor)).claim).toBe("pending");
      expect(load(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now),
      );

      // Both requests must see the pending ETag before either can finish
      // its real inventory check and submit a conditional replacement.
      const gate = yield* Deferred.make<void>();
      const arrivals = yield* Ref.make(0);
      const together = InstallationReader.of({
        ...reader,
        read: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.updateAndGet(arrivals, (n) => n + 1)) === 2)
              yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(gate);
            return yield* reader.read(input);
          }),
      });
      const tokens = [yield* login(1), yield* login(2)];
      const race = yield* Effect.forEach(
        tokens,
        (token) =>
          claimFirstOwner(request(token)).pipe(
            Effect.provideService(InstallationReader, together),
            asVisitor,
            at,
            Effect.match({
              onSuccess: (state) => state,
              onFailure: (error) => error.reason,
            }),
          ),
        { concurrency: 2 },
      ).pipe(Effect.timeout("3 seconds"));
      expect(yield* Ref.get(arrivals)).toBe(2);
      expect([...race].sort()).toEqual(["claimed", "conflict"]);
      const saved = readReady(db);
      ok(original.control.invitation);
      expect(saved.control.invitation?.record).toEqual(
        yield* Schema.decodeEffect(OwnerRecord)({
          reservation: original.control.invitation.reservation,
          state: "claimed",
          authenticatedAt: now - (race.indexOf("claimed") + 1),
          boundAt: now,
        }),
      );
      expect(saved.control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now),
      );
      using restarted = db.reopen();
      const resumed = yield* handoff(restarted, original);
      const again = Effect.provide(resumed.visitor);
      expect((yield* verify(restarted).pipe(again)).claim).toBe("claimed");
      expect(yield* firstOwnerStatus.pipe(again, at)).toBe("claimed");
      for (const token of tokens)
        expect(
          (yield* Effect.flip(claimFirstOwner(request(token)).pipe(again, at)))
            .reason,
        ).toBe("conflict");
      const repeat = resumed.installer;
      const writes = restarted.query("SELECT total_changes()").get();
      expect((yield* provision.pipe(Effect.provide(repeat.layer))).state).toBe(
        "installed",
      );
      expect(repeat.writes).toEqual([]);
      expect(restarted.query("SELECT total_changes()").get()).toEqual(writes);
      expect(readReady(restarted)).toEqual(saved);
    }).pipe(Effect.scoped),
  ));

test("a clock advance survives reopening, revocation settles the same invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, clock, now, at, login, provision, verify, probes } =
        yield* install(db);
      const { visitor } = yield* handoff(db, original);
      expect(yield* firstOwnerStatus.pipe(Effect.provide(visitor), at)).toBe(
        "pending",
      );
      using reopened = db.reopen();
      const resumed = yield* handoff(reopened, original);
      const revoke = revokeFirstOwnerInvitation.pipe(
        Effect.provide(resumed.recovery),
        at,
      );
      yield* clock.setTime((now - 1) * 1000);
      expect((yield* Effect.flip(revoke)).reason).toBe("denied");
      expect(load(reopened).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now),
      );
      yield* clock.setTime((now + 1) * 1000);
      expect(yield* revoke).toBe("revoked");
      using restarted = reopened.reopen();
      const {
        visitor: claim,
        recovery,
        installer,
      } = yield* handoff(restarted, original);
      expect(
        yield* operatorInvitationRecord.pipe(Effect.provide(recovery)),
      ).toBe("revoked");
      expect(
        (yield* Effect.flip(verify(restarted).pipe(Effect.provide(claim))))
          .reason,
      ).toBe("evidence");
      expect(yield* Ref.get(probes)).toBe(1);
      expect(
        (yield* Effect.flip(
          claimFirstOwner(request(yield* login(1))).pipe(
            Effect.provide(claim),
            at,
          ),
        )).reason,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(provision.pipe(Effect.provide(installer.layer))))
          .reason,
      ).toBe("denied");
      expect(load(restarted).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 1),
      );
    }).pipe(Effect.scoped),
  ));

for (const fault of ["clock", "application", "record"] as const)
  test(
    "a changed " +
      fault +
      " cannot replace the retained installation after reopening",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const { original, now, clock, at, login, provision } =
            yield* install(db);
          const { invitation } = original.control;
          ok(invitation);
          if (fault === "clock") {
            const { visitor } = yield* handoff(db, original);
            const { expiresAt } = invitation.reservation;
            yield* clock.setTime(expiresAt * 1000);
            expect(
              (yield* Effect.flip(
                firstOwnerStatus.pipe(Effect.provide(visitor), at),
              )).reason,
            ).toBe("denied");
            expect(load(db).control.invitation?.greatestSecond).toBe(
              InvitationWatermark.make(expiresAt),
            );
            db.run("UPDATE installation SET greatest = ?", [now - 45]);
            yield* clock.setTime(now * 1000);
          } else
            db.run(
              fault === "application"
                ? `UPDATE installation SET data = json_set(data, '$.control.application.provider', 'other')`
                : `UPDATE installation SET data = json_set(data, '$.control.invitation.record.reservation.ownerPrincipal', 'user:other')`,
            );
          using restarted = db.reopen();
          const first = yield* handoff(restarted, original);
          const changed = load(restarted);
          if (fault === "record")
            expect(() => first.time.exclusive(() => true)).toThrow();
          else if (fault === "application")
            expect(
              (yield* Effect.flip(
                provision.pipe(Effect.provide(first.installer.layer)),
              )).reason,
            ).toBe("evidence");
          else
            expect(
              (yield* Effect.flip(
                operatorInvitationRecord.pipe(Effect.provide(first.recovery)),
              )).reason,
            ).toBe("unavailable");
          expect(load(restarted)).toEqual(changed);
          expect(restarted.query("SELECT id FROM quarantine").get()).toEqual({
            id: 1,
          });
          if (fault === "clock")
            restarted.run("UPDATE installation SET greatest = ?", [
              invitation.greatestSecond,
            ]);
          else save(restarted, original);
          using restored = restarted.reopen();
          expect(load(restored)).toEqual(original);
          expect(
            restored.query("SELECT ready FROM dispatch_ready").get(),
          ).toEqual({ ready: 0 });
          const { visitor, time, installer } = yield* handoff(
            restored,
            original,
          );
          const writes = restored.query("SELECT total_changes()").get();
          expect(
            (yield* Effect.flip(
              claimFirstOwner(request(yield* login(1))).pipe(
                Effect.provide(visitor),
                at,
              ),
            )).reason,
          ).toBe("unavailable");
          expect(() => time.exclusive(() => true)).toThrow();
          expect(
            (yield* Effect.flip(
              provision.pipe(Effect.provide(installer.layer)),
            )).reason,
          ).toBe("evidence");
          expect(restored.query("SELECT total_changes()").get()).toEqual(
            writes,
          );
        }).pipe(Effect.scoped),
      ),
  );

test("a retained terminal receipt cannot revert to pending", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, at } = yield* install(db);
      const { recovery } = yield* handoff(db, original);
      yield* revokeFirstOwnerInvitation.pipe(Effect.provide(recovery), at);
      const receipt = readReady(db);
      ok(receipt.control.invitation);
      ok(original.control.invitation);
      save(db, {
        ...receipt,
        control: {
          ...receipt.control,
          invitation: {
            ...receipt.control.invitation,
            record: original.control.invitation.record,
          },
        },
      });
      using reopened = db.reopen();
      const resumed = yield* handoff(reopened, receipt);
      expect(() => resumed.time.exclusive(() => true)).toThrow();
      expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
        id: 1,
      });
    }).pipe(Effect.scoped),
  ));

test("a changed second during the final guard keeps the watermark and permits a later claim", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, now, clock, login, at } = yield* install(db);
      const { visitor } = yield* handoff(db, original);
      const claim = claimFirstOwner(request(yield* login(1))).pipe(
        Effect.provide(visitor),
      );
      let second = now;
      expect(
        (yield* Effect.flip(
          claim.pipe(atClaimDispatch(clock, now, () => ++second)),
        )).reason,
      ).toBe("denied");
      const pending = readReady(db);
      expect(pending.control.invitation?.record.state).toBe("pending");
      expect(pending.control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 2),
      );
      yield* clock.setTime((now + 3) * 1000);
      expect(yield* claim.pipe(at)).toBe("claimed");
    }).pipe(Effect.scoped),
  ));

test("catching a clock write failure cannot restore dispatch after reopening", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, now } = yield* install(db);
      const { time } = yield* handoff(db, original);
      db.run(`CREATE TRIGGER lose_clock BEFORE UPDATE OF greatest ON installation
        BEGIN SELECT RAISE(IGNORE); END`);
      time.exclusive((advance) => {
        expect(() => advance(now)).toThrow();
      });
      using reopened = db.reopen();
      reopened.run("DROP TRIGGER lose_clock");
      expect(() => readReady(reopened)).toThrow();
      expect(load(reopened)).toEqual(original);
    }).pipe(Effect.scoped),
  ));

for (const handling of ["propagated", "caught", "mismatched readback"] as const)
  test(
    "a " +
      handling +
      " claim write failure freezes both services and the clock on restart",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const { original, now, at, login, clock, verify, provision, probes } =
            yield* install(db);
          const { visitor } = yield* handoff(db, original);
          db.run(
            handling === "mismatched readback"
              ? `CREATE TRIGGER lose_claim AFTER UPDATE OF data ON installation
               WHEN json_extract(OLD.data,'$.control.invitation.record.state') = 'pending'
                 AND json_extract(NEW.data,'$.control.invitation.record.state') = 'claimed'
               BEGIN UPDATE installation SET data = json_set(data, '$.control.application.provider', 'other'); END`
              : `CREATE TRIGGER lose_claim BEFORE UPDATE OF data ON installation
               WHEN json_extract(NEW.data,'$.control.invitation.record.state') = 'claimed'
               BEGIN SELECT RAISE(IGNORE); END`,
          );
          const claim = claimFirstOwner(request(yield* login(1)));
          const control = yield* OwnerControl.pipe(Effect.provide(visitor));
          let caught = false;
          const wrapped = OwnerControl.of({
            ...control,
            store: {
              get: control.store.get,
              submitNow(...args) {
                try {
                  return control.store.submitNow(...args);
                } catch {
                  caught = true;
                  return undefined;
                }
              },
            },
          });
          const attempt = claim.pipe(
            Effect.provideService(
              OwnerControl,
              handling === "caught" ? wrapped : control,
            ),
            Effect.provide(visitor),
            atClaimDispatch(clock, now, now + 5),
          );
          expect((yield* Effect.flip(attempt)).reason).toBe("unavailable");
          expect(caught).toBe(handling === "caught");
          const frozen = load(db);
          expect(frozen.control.invitation?.record.state).toBe("pending");
          expect(frozen.control.application).toEqual(
            original.control.application,
          );
          expect(frozen.control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + 5),
          );
          using restarted = db.reopen();
          restarted.run("DROP TRIGGER lose_claim");
          const resumed = yield* handoff(restarted, original);
          const again = Effect.provide(resumed.visitor);
          expect(() => resumed.time.exclusive(() => true)).toThrow();
          ok(original.control.invitation);
          expect(
            yield* resumed.reader
              .read(original.control.invitation.reservation.target)
              .pipe(
                Effect.match({
                  onSuccess: () => null,
                  onFailure: (error) => error.reason,
                }),
              ),
          ).toBe("evidence");
          expect((yield* Effect.flip(claim.pipe(again, at))).reason).toBe(
            "unavailable",
          );
          expect(
            (yield* Effect.flip(firstOwnerStatus.pipe(again, at))).reason,
          ).toBe("unavailable");
          expect(
            (yield* Effect.flip(
              revokeFirstOwnerInvitation.pipe(
                Effect.provide(resumed.recovery),
                at,
              ),
            )).reason,
          ).toBe("unavailable");
          expect(
            (yield* Effect.flip(verify(restarted).pipe(again))).reason,
          ).toBe("evidence");
          expect(yield* Ref.get(probes)).toBe(0);
          const repeat = resumed.installer;
          expect(
            (yield* Effect.flip(provision.pipe(Effect.provide(repeat.layer))))
              .reason,
          ).toBe("evidence");
          expect(repeat.writes).toEqual([]);
          expect(load(restarted)).toEqual(frozen);
        }).pipe(Effect.scoped),
      ),
  );
