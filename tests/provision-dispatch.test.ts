import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Clock, Deferred, Effect, Fiber } from "effect";
import { TestClock } from "effect/testing";

import { InvitationWatermark } from "../src/hosts/first-owner.ts";
import {
  InstallationOperator,
  provisionInstallation,
} from "../src/hosts/provision-installation.ts";
import { empty, reader, target } from "./installation-fixture.ts";
import {
  fresh,
  initial,
  load,
  operator,
} from "./provision-installation-fixture.ts";

for (const stopAfter of ["record-invite", "serve", "record-serve"])
  test(
    "expiry during preparation after " +
      stopAfter +
      " survives restart and clock rollback",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const clock = yield* TestClock.make();
          yield* clock.setTime(1_800_000_000_000);
          const plan = yield* initial;
          const run = provisionInstallation(target, plan).pipe(
            Effect.provideService(Clock.Clock, clock),
          );
          const held = operator(db, { stopAfter });
          yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
          const delayed = operator(db, {
            afterPrepare: clock.setTime(1_800_000_600_000),
          });
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(delayed.layer))))
              .reason,
          ).toBe("denied");
          expect(delayed.writes).toEqual([]);
          using reopened = Database.deserialize(db.serialize());
          expect(load(reopened).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(1_800_000_600),
          );
          yield* clock.setTime(1_800_000_001_000);
          const retry = operator(reopened);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
          ).toBe("denied");
          expect(load(reopened).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(1_800_000_600),
          );
          expect(retry.writes).toEqual([]);
          expect(load(reopened).inventory.resources.gateway?.state).toBe(
            stopAfter === "record-invite" ? "staged" : "serving",
          );
          expect(load(reopened).inventory.journal?.phase).toBe("reserved");
        }).pipe(Effect.scoped),
      ),
  );

test("a failed serving mutation cannot roll back a clock advance", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const clock = yield* TestClock.make();
      yield* clock.setTime(1_800_000_000_000);
      const run = provisionInstallation(target, yield* initial).pipe(
        Effect.provideService(Clock.Clock, clock),
      );
      const held = operator(db, { stopAfter: "record-invite" });
      yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
      db.run(`CREATE TRIGGER reject_serving BEFORE UPDATE ON installation
      WHEN json_extract(NEW.data, '$.inventory.resources.gateway.state') = 'serving'
      BEGIN SELECT RAISE(ABORT, 'synthetic write failure'); END`);
      yield* clock.setTime(1_800_000_010_000);
      const interrupted = operator(db);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(interrupted.layer))))
          .reason,
      ).toBe("evidence");
      using reopened = Database.deserialize(db.serialize());
      reopened.run("DROP TRIGGER reject_serving");
      expect(load(reopened).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(1_800_000_010),
      );
      yield* clock.setTime(1_800_000_005_000);
      const retry = operator(reopened);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
      ).toBe("denied");
      expect(load(reopened).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(1_800_000_010),
      );
      expect(retry.writes).toEqual([]);
      expect(load(reopened).inventory.resources.gateway?.state).toBe("staged");
      yield* clock.setTime(1_800_000_011_000);
      yield* run.pipe(Effect.provide(retry.layer));
      expect(load(reopened).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(1_800_000_011),
      );
      expect(retry.writes).toEqual([
        "serve",
        "record-serve",
        "record-complete",
      ]);
    }).pipe(Effect.scoped),
  ));

test("invalid seed seconds and overflowing expiry leave the reservation retryable", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const clock = yield* TestClock.make();
      yield* clock.setTime(1_800_000_000_000);
      const run = provisionInstallation(target, yield* initial).pipe(
        Effect.provideService(Clock.Clock, clock),
      );
      const held = operator(db, { stopAfter: "record-project" });
      yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
      const prior = load(db);
      expect(prior.control.invitation).toBeNull();
      for (const invalid of [0, 9_999_999_999_000]) {
        yield* clock.setTime(invalid);
        const rejected = operator(db);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer)))).reason,
        ).toBe("evidence");
        expect(rejected.writes).toEqual([]);
        expect(load(db)).toEqual(prior);
      }
      yield* clock.setTime(1_800_000_000_000);
      const stale = operator(db, { afterPrepare: clock.setTime(0) });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(stale.layer)))).reason,
      ).toBe("conflict");
      expect(stale.writes).toEqual([]);
      expect(load(db)).toEqual(prior);
      using reopened = Database.deserialize(db.serialize());
      yield* clock.setTime(1_800_000_001_000);
      const resumed = operator(reopened);
      yield* run.pipe(Effect.provide(resumed.layer));
      expect(resumed.writes[0]).toBe("invite");
      expect(load(reopened).control.invitation?.record.state).toBe("pending");
    }).pipe(Effect.scoped),
  ));

test("an operator cannot skip, reuse or defer the submission guard", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const plan = yield* initial;
      let reads = 0;
      const run = (apply: typeof InstallationOperator.Service.apply) =>
        provisionInstallation(target, plan).pipe(
          Effect.provide(reader(empty)),
          Effect.provideService(
            InstallationOperator,
            InstallationOperator.of({
              read: () =>
                Effect.sync(() => {
                  reads++;
                  return {
                    checkpoint: null,
                    application: null,
                    invitation: null,
                  };
                }),
              apply,
            }),
          ),
        );
      const omitted = run(() => Effect.succeed("applied"));
      expect((yield* Effect.flip(omitted)).reason).toBe("conflict");
      expect(reads).toBe(1);
      const repeated = run((_before, _state, _write, ready) =>
        Effect.sync(() => {
          expect(ready(() => undefined)).toBe(true);
          expect(ready(() => undefined)).toBe(false);
          return "conflict" as const;
        }),
      );
      expect((yield* Effect.flip(repeated)).reason).toBe("conflict");
      const latch = yield* Deferred.make<() => boolean>();
      const interrupted = run((_before, _state, _write, ready) =>
        Deferred.succeed(latch, () => ready(() => undefined)).pipe(
          Effect.andThen(Effect.never),
        ),
      );
      const fiber = yield* Effect.forkChild(interrupted);
      const late = yield* Deferred.await(latch);
      yield* Fiber.interrupt(fiber);
      expect(late()).toBe(false);
    }),
  ));
