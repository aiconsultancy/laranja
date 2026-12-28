import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Clock, Deferred, Effect, Ref, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  claimFirstOwner,
  firstOwnerStatus,
  InvitationWatermark,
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
import { request } from "./first-owner-fixture.ts";
import { target } from "./installation-fixture.ts";
import {
  fresh,
  initial,
  load,
  operator,
  readReady,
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
  yield* provision.pipe(Effect.provide(operator(db).layer));
  const original = readReady(db);
  const { invitation } = original.control;
  ok(invitation);
  const { reservation } = invitation;
  expect(invitation.record.state).toBe("pending");
  expect(invitation.greatestSecond).toBe(InvitationWatermark.make(now - 60));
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
  const verify = (journal: InstallationJournal) => {
    // All other inputs are fixed. The only possible change is one
    // pending-to-terminal transition, persisted across reopen.
    const epoch = () =>
      readReady(journal).control.invitation?.record.state === "pending" ? 1 : 2;
    return verifyInstallation(target).pipe(
      Effect.provideService(InstallationVerifier, {
        current: () => ({ ...expected, epoch: epoch() }),
        probe: (_, probeId) =>
          Effect.map(Clock.currentTimeMillis, (time) => ({
            ...observedInstallation(reservation, time).measurement,
            probeId,
            epoch: epoch(),
          })),
      }),
      at,
    );
  };
  return { original, now, clock, login, at, provision, verify };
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
      const repeat = operator(restarted);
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
      const { original, clock, now, at, login, provision, verify } =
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
      const { visitor: claim, recovery } = yield* handoff(restarted, original);
      expect(
        yield* operatorInvitationRecord.pipe(Effect.provide(recovery)),
      ).toBe("revoked");
      expect(
        (yield* Effect.flip(verify(restarted).pipe(Effect.provide(claim))))
          .reason,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(
          claimFirstOwner(request(yield* login(1))).pipe(
            Effect.provide(claim),
            at,
          ),
        )).reason,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(
          provision.pipe(Effect.provide(operator(restarted).layer)),
        )).reason,
      ).toBe("denied");
      expect(load(restarted).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 1),
      );
    }).pipe(Effect.scoped),
  ));

test("a lost claim write freezes both owner services and their shared clock across restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, now, at, login } = yield* install(db);
      const { visitor } = yield* handoff(db, original);
      db.run(`CREATE TRIGGER lose_claim BEFORE UPDATE OF data ON installation
        WHEN json_extract(NEW.data,'$.control.invitation.record.state') = 'claimed'
        BEGIN SELECT RAISE(IGNORE); END`);
      const claim = claimFirstOwner(request(yield* login(1))).pipe(at);
      expect(
        (yield* Effect.flip(claim.pipe(Effect.provide(visitor)))).reason,
      ).toBe("unavailable");
      const frozen = load(db);
      expect(frozen.control.invitation?.record.state).toBe("pending");
      expect(frozen.control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now),
      );
      using restarted = db.reopen();
      restarted.run("DROP TRIGGER lose_claim");
      const resumed = yield* handoff(restarted, original);
      const again = Effect.provide(resumed.visitor);
      expect(() => resumed.time.exclusive(() => true)).toThrow();
      expect((yield* Effect.flip(claim.pipe(again))).reason).toBe(
        "unavailable",
      );
      expect(
        (yield* Effect.flip(firstOwnerStatus.pipe(again, at))).reason,
      ).toBe("unavailable");
      expect(
        (yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(Effect.provide(resumed.recovery), at),
        )).reason,
      ).toBe("unavailable");
      expect(load(restarted)).toEqual(frozen);
    }).pipe(Effect.scoped),
  ));
