import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";
import { TestClock } from "effect/testing";

import { provisionInstallation } from "../src/hosts/provision-installation.ts";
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
          using restarted = Database.deserialize(db.serialize());
          const rejected = operator(restarted);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer))))
              .reason,
          ).toBe("evidence");
          expect(rejected.writes).toEqual([]);
          expect(restarted.query("SELECT * FROM installation").get()).toEqual(
            prior,
          );
          using frozen = Database.deserialize(restarted.serialize());
          expect(
            frozen.query("SELECT ready,seeded FROM dispatch_ready").get(),
          ).toEqual({ ready: 0, seeded: 1 });
        }).pipe(Effect.scoped),
      ),
  );

const abort = "RAISE(ABORT, 'synthetic write failure')";
const ignore = "RAISE(IGNORE)";
for (const [failure, markerFault, freezeFault] of [
  ["ignored freeze", null, ignore],
  ["aborted freeze", null, abort],
  ["ignored quarantine", ignore, null],
  ["aborted quarantine", abort, null],
  ["ignored writes to both stops", ignore, ignore],
  ["aborted writes to both stops", abort, abort],
] as const)
  test(failure + " cannot permit automatic recovery", () =>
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
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer)))).reason,
        ).toBe("evidence");
        expect(rejected.writes).toEqual([]);
        if (markerFault && freezeFault) {
          expect(() => db.query("SELECT 1").get()).toThrow();
          return;
        }
        using reopened = Database.deserialize(db.serialize());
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
        const retry = operator(reopened);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
        ).toBe("evidence");
        expect(retry.writes).toEqual([]);
        expect(load(reopened)).toEqual(original);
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
