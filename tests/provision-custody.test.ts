import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { existsSync, renameSync } from "node:fs";

import { Effect } from "effect";

import {
  claimFirstOwner,
  firstOwnerStatus,
  InvitationWatermark,
  OwnerControl,
  operatorInvitationRecord,
  revokeFirstOwnerInvitation,
} from "../src/hosts/first-owner.ts";
import { atClaimDispatch, request } from "./first-owner-fixture.ts";
import { fresh, load, readReady } from "./provision-installation-fixture.ts";
import { handoff, install, takeCustody } from "./provision-owner-fixture.ts";

for (const decision of ["claimed", "revoked"] as const)
  test(
    "the operator retains " +
      decision +
      " across complete supervisor loss and rejects the pending clone",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using seed = fresh();
          const { original, now, login, at, provision, verify } =
            yield* install(seed);
          const installed = seed.serialize();
          const supervisorPath = seed.filename;
          using operator = takeCustody(seed, original);
          expect(existsSync(supervisorPath)).toBe(false);
          expect(() => readReady(seed)).toThrow();
          expect(() => seed.reopen()).toThrow();
          expect(() => seed.transfer()).toThrow("cannot transfer installation");
          const token = yield* login(1);
          const settle = Effect.gen(function* () {
            using db = operator.resume(installed);
            expect(() => operator.resume(installed)).toThrow(
              "operator journal in use",
            );
            expect(() => db.reopen()).toThrow("operator comparison required");
            const services = yield* handoff(db, original);
            expect((yield* verify(services)).claim).toBe("pending");
            const pending = db.serialize();
            const previous = readReady(db);
            // Keep the second unchanged so clock equality cannot conceal a
            // rollback of the decision.
            const outcome =
              decision === "claimed"
                ? yield* claimFirstOwner(request(token)).pipe(
                    Effect.provide(services.visitor),
                    at,
                  )
                : yield* revokeFirstOwnerInvitation.pipe(
                    Effect.provide(services.recovery),
                    at,
                  );
            expect(outcome).toBe(decision);
            const current = readReady(db);
            expect(current.control.invitation?.greatestSecond).toBe(
              InvitationWatermark.make(now),
            );
            expect(previous.control.invitation?.greatestSecond).toBe(
              current.control.invitation?.greatestSecond,
            );
            return { current, latest: db.serialize(), pending };
          });
          const { current, latest, pending } = yield* settle;
          expect(operator.inspect()).toEqual({
            snapshot: current,
            admitted: true,
            ready: true,
            quarantined: false,
          });
          {
            using db = operator.resume(latest);
            const services = yield* handoff(db, original);
            const { installer, visitor, recovery } = services;
            expect(
              yield* operatorInvitationRecord.pipe(Effect.provide(recovery)),
            ).toBe(decision);
            const repeated = provision.pipe(Effect.provide(installer.layer));
            if (decision === "claimed") {
              expect((yield* verify(services)).claim).toBe("claimed");
              expect((yield* repeated).state).toBe("installed");
            } else {
              expect((yield* Effect.flip(verify(services))).reason).toBe(
                "evidence",
              );
              expect((yield* Effect.flip(repeated)).reason).toBe("denied");
            }
            expect(installer.writes).toEqual([]);
            expect(
              (yield* Effect.flip(
                claimFirstOwner(request(token)).pipe(
                  Effect.provide(visitor),
                  at,
                ),
              )).reason,
            ).toBe("conflict");
            expect(
              (yield* Effect.flip(
                revokeFirstOwnerInvitation.pipe(Effect.provide(recovery), at),
              )).reason,
            ).toBe("conflict");
            expect(readReady(db)).toEqual(current);
            expect(db.serialize().equals(latest)).toBe(true);
          }
          expect(() => operator.resume(pending)).toThrow();
          expect(operator.inspect()).toEqual({
            snapshot: current,
            admitted: false,
            ready: false,
            quarantined: true,
          });
          expect(() => operator.resume(latest)).toThrow();
        }).pipe(Effect.scoped),
      ),
  );

test("an observed expiry survives a cold restart, clock rollback and a restored pending copy", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using seed = fresh();
      const { original, now, clock, login, at, provision } =
        yield* install(seed);
      const { invitation } = original.control;
      ok(invitation);
      const installed = seed.serialize();
      using operator = takeCustody(seed, original);
      const { expiresAt } = invitation.reservation;
      const advance = Effect.gen(function* () {
        using db = operator.resume(installed);
        const { visitor } = yield* handoff(db, original);
        yield* clock.setTime(expiresAt * 1000);
        expect(
          (yield* Effect.flip(
            firstOwnerStatus.pipe(Effect.provide(visitor), at),
          )).reason,
        ).toBe("denied");
        return db.serialize();
      });
      const expired = yield* advance;
      yield* clock.setTime(now * 1000);
      {
        using db = operator.resume(expired);
        const { visitor, installer } = yield* handoff(db, original);
        expect(
          (yield* Effect.flip(
            claimFirstOwner(request(yield* login(1))).pipe(
              Effect.provide(visitor),
              at,
            ),
          )).reason,
        ).toBe("denied");
        expect(
          (yield* Effect.flip(provision.pipe(Effect.provide(installer.layer))))
            .reason,
        ).toBe("denied");
        expect(installer.writes).toEqual([]);
      }
      expect(() => operator.resume(installed)).toThrow();
      const stopped = operator.inspect();
      expect(stopped).toMatchObject({
        admitted: false,
        ready: false,
        quarantined: true,
      });
      expect(stopped.snapshot.control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(expiresAt),
      );
    }).pipe(Effect.scoped),
  ));

for (const image of ["earlier", "frozen"] as const)
  test(
    "a signed claim interrupted after clock advance refuses the " +
      image +
      " image first",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using seed = fresh();
          const { original, now, clock, login } = yield* install(seed);
          const installed = seed.serialize();
          using operator = takeCustody(seed, original);
          const interrupt = Effect.gen(function* () {
            using db = operator.resume(installed);
            const { visitor } = yield* handoff(db, original);
            const control = yield* OwnerControl.pipe(Effect.provide(visitor));
            let prior: typeof InvitationWatermark.Type | undefined;
            let frozen: Uint8Array | undefined;
            const stopped = OwnerControl.of({
              ...control,
              store: {
                get: control.store.get,
                submitNow(key, value, etag, guard) {
                  return control.store.submitNow(key, value, etag, () => {
                    prior = load(db).control.invitation?.greatestSecond;
                    if (!guard()) return false;
                    // The signed claim passed its submission guard. Lose this
                    // supervisor before the pending record can be replaced.
                    frozen = db.serialize();
                    db.close();
                    throw new Error("supervisor interrupted");
                  });
                },
              },
            });
            const failure = yield* Effect.flip(
              claimFirstOwner(request(yield* login(1))).pipe(
                Effect.provideService(OwnerControl, stopped),
                Effect.provide(visitor),
                atClaimDispatch(clock, now, now + 5),
              ),
            );
            expect(failure.reason).toBe("unavailable");
            expect(prior).toBe(InvitationWatermark.make(now));
            ok(frozen);
            return frozen;
          });
          const frozen = yield* interrupt;
          const before = operator.inspect();
          expect(before).toMatchObject({
            admitted: true,
            ready: false,
            quarantined: false,
          });
          const { invitation } = before.snapshot.control;
          expect(invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + 5),
          );
          expect(invitation?.record.state).toBe("pending");
          expect(() =>
            operator.resume(image === "earlier" ? installed : frozen),
          ).toThrow();
          expect(operator.inspect()).toEqual({ ...before, admitted: false });
        }).pipe(Effect.scoped),
      ),
  );

test("matching image bytes cannot override the independently retained application receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using seed = fresh();
      const { original } = yield* install(seed);
      const installed = seed.serialize();
      using operator = takeCustody(seed, original);
      const changed = (() => {
        using db = operator.resume(installed);
        db.run(
          "UPDATE installation SET data = json_set(data, '$.control.application.provider', 'other')",
        );
        expect(readReady(db).control.application?.provider).not.toBe(
          original.control.application?.provider,
        );
        return db.serialize();
      })();
      const before = operator.inspect();
      expect(before).toMatchObject({
        admitted: true,
        ready: true,
        quarantined: false,
      });
      expect(() => operator.resume(changed)).toThrow();
      expect(operator.inspect()).toEqual({
        snapshot: before.snapshot,
        admitted: false,
        ready: false,
        quarantined: true,
      });
    }).pipe(Effect.scoped),
  ));

test("a missing operator journal cannot reissue admission when matching bytes return", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using seed = fresh();
      const { original } = yield* install(seed);
      const installed = seed.serialize();
      using operator = takeCustody(seed, original);
      const path = (() => {
        using db = operator.resume(installed);
        return db.filename;
      })();
      renameSync(path, path + ".held");
      expect(() => operator.resume(installed)).toThrow();
      expect(existsSync(path)).toBe(false);
      renameSync(path + ".held", path);
      expect(operator.inspect()).toEqual({
        snapshot: original,
        admitted: false,
        ready: true,
        quarantined: false,
      });
      expect(() => operator.resume(installed)).toThrow();
    }).pipe(Effect.scoped),
  ));
