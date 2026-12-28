import { expect, test } from "bun:test";
import { existsSync } from "node:fs";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  InstallationReader,
  InstallationTarget,
} from "../src/hosts/installation.ts";
import {
  InstallationOperator,
  provisionInstallation,
} from "../src/hosts/provision-installation.ts";
import { target } from "./installation-fixture.ts";
import {
  fresh,
  initial,
  load,
  operator,
  save,
} from "./provision-installation-fixture.ts";

for (const [missing, update] of [
  ["invitation", "data = json_set(data, '$.control.invitation', NULL)"],
  ["clock", "greatest = NULL"],
  [
    "invitation and clock",
    "data = json_set(data, '$.control.invitation', NULL), greatest = NULL",
  ],
] as const)
  test(
    "loss of the " + missing + " before its checkpoint cannot allow reseeding",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const clock = yield* TestClock.make();
          yield* clock.setTime(1_800_000_000_000);
          const run = provisionInstallation(target, yield* initial).pipe(
            Effect.provideService(Clock.Clock, clock),
          );
          const held = operator(db, { stopAfter: "invite" });
          yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
          db.run("UPDATE installation SET " + update);
          const prior = db.query("SELECT * FROM installation").get();
          yield* clock.setTime(1_799_999_900_000);
          using restarted = db.reopen();
          const rejected = operator(restarted);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer))))
              .reason,
          ).toBe("evidence");
          expect(rejected.writes).toEqual([]);
          expect(restarted.query("SELECT * FROM installation").get()).toEqual(
            prior,
          );
          using frozen = restarted.reopen();
          expect(
            frozen.query("SELECT ready,seeded FROM dispatch_ready").get(),
          ).toEqual({ ready: 0, seeded: 1 });
        }).pipe(Effect.scoped),
      ),
  );

const abort = "RAISE(ABORT, 'synthetic write failure')";
const ignore = "RAISE(IGNORE)";
for (const [failure, markerFault, freezeFault, removalFault] of [
  ["ignored freeze", null, ignore],
  ["aborted freeze", null, abort],
  ["ignored quarantine", ignore, null],
  ["aborted quarantine", abort, null],
  ["ignored writes to both stops", ignore, ignore],
  ["aborted writes to both stops", abort, abort],
  ["aborted stops and failed admission removal", abort, abort, true],
] as const)
  test(failure + " cannot permit automatic recovery", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const removals: string[] = [];
        const failRemoval = (path: string) => {
          removals.push(path);
          throw new Error("synthetic admission removal failure");
        };
        using db = fresh(removalFault ? failRemoval : undefined);
        const clock = yield* TestClock.make();
        yield* clock.setTime(1_800_000_000_000);
        const run = provisionInstallation(target, yield* initial).pipe(
          Effect.provideService(Clock.Clock, clock),
        );
        const held = operator(db, { stopAfter: "invite" });
        yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
        const original = load(db);
        expect(original.control.invitation).not.toBeNull();
        if (freezeFault)
          db.run(`CREATE TRIGGER stop_freeze BEFORE UPDATE OF ready ON dispatch_ready
            WHEN NEW.ready = 0 BEGIN SELECT ${freezeFault}; END`);
        if (markerFault)
          db.run(`CREATE TRIGGER stop_marker BEFORE INSERT ON quarantine
            BEGIN SELECT ${markerFault}; END`);
        const losePair = Effect.sync(() =>
          save(db, {
            ...original,
            control: { ...original.control, invitation: null },
          }),
        );
        // Exercise detection on initial read as well as late loss before submission.
        const late = markerFault === abort || freezeFault === abort;
        if (!late) yield* losePair;
        const rejected = operator(db, late ? { afterPrepare: losePair } : {});
        const reason = markerFault && freezeFault ? "reconcile" : "evidence";
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer)))).reason,
        ).toBe(reason);
        expect(rejected.writes).toEqual([]);
        if (reason === "reconcile")
          expect(() => db.query("SELECT 1").get()).toThrow();
        if (removalFault) expect(removals.map(existsSync)).toEqual([true]);
        using reopened = db.reopen();
        reopened.run("DROP TRIGGER IF EXISTS stop_freeze");
        reopened.run("DROP TRIGGER IF EXISTS stop_marker");
        expect(
          reopened.query("SELECT ready,seeded FROM dispatch_ready").get(),
        ).toEqual({ ready: freezeFault ? 1 : 0, seeded: 1 });
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual(
          markerFault ? null : { id: 1 },
        );
        save(reopened, original);
        expect(load(reopened)).toEqual(original);
        using restored = reopened.reopen();
        const retry = operator(restored);
        const checked = yield* Schema.decodeEffect(InstallationTarget)(target);
        const readers = yield* Effect.all([
          InstallationReader,
          InstallationOperator,
        ]).pipe(Effect.provide(retry.layer));
        for (const reader of readers)
          expect(
            yield* reader.read(checked).pipe(
              Effect.match({
                onFailure: (error) => error.reason,
                onSuccess: () => null,
              }),
            ),
          ).toBe(reason);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
        ).toBe(reason);
        expect(retry.writes).toEqual([]);
        expect(load(restored)).toEqual(original);
      }).pipe(Effect.scoped),
    ),
  );

test("a missing readiness row never authorises a fresh installation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      db.run("DELETE FROM dispatch_ready");
      const { layer, writes } = operator(db);
      const run = provisionInstallation(target, yield* initial).pipe(
        Effect.provide(layer),
      );
      expect((yield* Effect.flip(run)).reason).toBe("evidence");
      expect(writes).toEqual([]);
    }),
  ));

for (const corrupt of ["truncated", "duplicate key"] as const)
  test(
    "raw " +
      corrupt +
      " JSON with a stored clock is quarantined before normalisation",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using db = fresh();
          const clock = yield* TestClock.make();
          yield* clock.setTime(1_800_000_000_000);
          const run = provisionInstallation(target, yield* initial).pipe(
            Effect.provideService(Clock.Clock, clock),
          );
          const held = operator(db, { stopAfter: "invite" });
          yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
          const original = load(db);
          expect(original.control.invitation).not.toBeNull();
          // Simulate out-of-band corruption that ordinary writes cannot commit.
          db.run("PRAGMA ignore_check_constraints = ON");
          db.run(
            corrupt === "truncated"
              ? "UPDATE installation SET data = substr(data,1,length(data)-1)"
              : `UPDATE installation SET data = '{"control":null,' || substr(data,2)`,
          );
          db.run("PRAGMA ignore_check_constraints = OFF");
          const refused = operator(db);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(refused.layer))))
              .reason,
          ).toBe("evidence");
          expect(refused.writes).toEqual([]);
          using reopened = db.reopen();
          expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
            id: 1,
          });
          expect(
            reopened.query("SELECT ready,seeded FROM dispatch_ready").get(),
          ).toEqual({ ready: 0, seeded: 1 });
          save(reopened, original);
          const retry = operator(reopened);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
          ).toBe("evidence");
          expect(retry.writes).toEqual([]);
        }).pipe(Effect.scoped),
      ),
  );
