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

const ignoreFreeze = `CREATE TRIGGER ignore_freeze BEFORE UPDATE OF ready ON dispatch_ready
  WHEN NEW.ready = 0 BEGIN SELECT RAISE(IGNORE); END`;

for (const writable of [true, false])
  test(
    writable
      ? "quarantine survives a silently ignored freeze and a restored pair"
      : "an unrecordable stop takes the journal out of service",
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
          db.run(ignoreFreeze);
          if (!writable)
            db.run(
              "CREATE TRIGGER ignore_quarantine BEFORE INSERT ON quarantine BEGIN SELECT RAISE(IGNORE); END",
            );
          save(db, {
            ...original,
            control: { ...original.control, invitation: null },
          });
          const rejected = operator(db);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(rejected.layer))))
              .reason,
          ).toBe("evidence");
          expect(rejected.writes).toEqual([]);
          if (!writable) {
            expect(() => db.query("SELECT 1").get()).toThrow();
            return;
          }
          expect(
            db.query("SELECT ready,seeded FROM dispatch_ready").get(),
          ).toEqual({ ready: 1, seeded: 1 });
          using reopened = Database.deserialize(db.serialize());
          reopened.run("DROP TRIGGER ignore_freeze");
          save(reopened, original);
          expect(load(reopened)).toEqual(original);
          expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
            id: 1,
          });
          const retry = operator(reopened);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
          ).toBe("evidence");
          expect(retry.writes).toEqual([]);
          expect(load(reopened)).toEqual(original);
        }).pipe(Effect.scoped),
      ),
  );
