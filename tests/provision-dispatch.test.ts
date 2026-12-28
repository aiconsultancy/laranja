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
  save,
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
      yield* clock.setTime(1_800_000_000_000);
      db.run(`CREATE TRIGGER abort_seed BEFORE UPDATE ON installation
        BEGIN SELECT RAISE(ABORT, 'seed aborted'); END`);
      const aborted = operator(db);
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(aborted.layer)))).reason,
      ).toBe("evidence");
      expect(aborted.writes).toEqual([]);
      expect(load(db)).toEqual(prior);
      db.run("DROP TRIGGER abort_seed");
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
      expect((yield* Effect.flip(omitted)).reason).toBe("evidence");
      expect(reads).toBe(1);
      const noProgress = run((_before, _state, _write, ready) =>
        Effect.sync(() => {
          expect(ready(() => undefined)).toBe(true);
          return "applied" as const;
        }),
      );
      expect((yield* Effect.flip(noProgress)).reason).toBe("conflict");
      expect(reads).toBe(3);
      const repeated = run((_before, _state, _write, ready) =>
        Effect.sync(() => {
          expect(ready(() => undefined)).toBe(true);
          expect(ready(() => undefined)).toBe(false);
          return "conflict" as const;
        }),
      );
      expect((yield* Effect.flip(repeated)).reason).toBe("conflict");
      let leaked: () => boolean = () => true;
      const thrown = run((_before, _state, _write, ready) => {
        leaked = () => ready(() => undefined);
        throw new Error("synchronous adapter failure");
      });
      expect((yield* Effect.exit(thrown))._tag).toBe("Failure");
      expect(leaked()).toBe(false);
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

for (const [title, first, next, count] of [
  ["do not sample until the durable stop is confirmed", 600, 1, 0],
  ["retain expiry on the first serving sample", 600, 1, 1],
  [
    "retain a mid-guard second change even within the invitation window",
    10,
    11,
    2,
  ],
] as const)
  test(title, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const clock = yield* TestClock.make();
        yield* clock.setTime(1_800_000_000_000);
        const run = provisionInstallation(target, yield* initial);
        const held = operator(db, { stopAfter: "record-invite" });
        yield* Effect.flip(
          run.pipe(
            Effect.provide(held.layer),
            Effect.provideService(Clock.Clock, clock),
          ),
        );
        if (count === 0)
          db.run(
            "CREATE TRIGGER keep_ready BEFORE DELETE ON dispatch_ready BEGIN SELECT RAISE(IGNORE); END",
          );
        const sampledWhileStopped: boolean[] = [];
        const retry = operator(db);
        const failure = yield* Effect.flip(
          run.pipe(
            Effect.provide(retry.layer),
            Effect.provideService(Clock.Clock, {
              currentTimeMillis: clock.currentTimeMillis,
              currentTimeMillisUnsafe: () => {
                sampledWhileStopped.push(
                  db.query("SELECT id FROM dispatch_ready").get() === null,
                );
                return (
                  (1_800_000_000 +
                    (sampledWhileStopped.length === 1 ? first : next)) *
                  1000
                );
              },
              currentTimeNanos: clock.currentTimeNanos,
              currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
              monotonicTimeNanos: clock.monotonicTimeNanos,
              monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
              sleep: (duration) => clock.sleep(duration),
            }),
          ),
        );
        expect(failure.reason).toBe(count === 0 ? "evidence" : "denied");
        expect(sampledWhileStopped).toHaveLength(count);
        expect(sampledWhileStopped).not.toContain(false);
        expect(retry.writes).toEqual([]);
        expect(load(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(
            1_800_000_000 + (count === 0 ? 0 : Math.max(first, next)),
          ),
        );
        expect(load(db).inventory.resources.gateway?.state).toBe("staged");
      }).pipe(Effect.scoped),
    ),
  );

for (const [mode, trigger] of [
  ["ignored", "BEFORE UPDATE ON installation BEGIN SELECT RAISE(IGNORE); END"],
  [
    "reverted",
    `AFTER UPDATE ON installation
     WHEN NEW.greatest > OLD.greatest
     BEGIN UPDATE installation SET greatest = OLD.greatest; END`,
  ],
] as const)
  test(
    "dispatch stays frozen across restarts when a watermark write is " + mode,
    () =>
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
          const prior = load(db);
          db.run("CREATE TRIGGER lose_time " + trigger);
          yield* clock.setTime(1_800_000_600_000);
          const failed = operator(db);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(failed.layer)))).reason,
          ).toBe("evidence");
          expect(failed.writes).toEqual([]);
          expect(load(db)).toEqual(prior);
          using restarted = Database.deserialize(db.serialize());
          restarted.run("DROP TRIGGER lose_time");
          yield* clock.setTime(1_800_000_001_000);
          const retry = operator(restarted);
          expect(
            (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
          ).toBe("evidence");
          expect(retry.writes).toEqual([]);
          expect(load(restarted)).toEqual(prior);
        }).pipe(Effect.scoped),
      ),
  );

test("a concurrent trusted clock advance invalidates the prepared mutation", () =>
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
      const { inventory, control } = load(db);
      const { invitation } = control;
      if (!invitation) return yield* Effect.die("missing invitation");
      const greatestSecond = InvitationWatermark.make(1_800_000_001);
      yield* clock.setTime(1_800_000_001_000);
      const stale = operator(db, {
        afterPrepare: Effect.sync(() => {
          save(db, {
            inventory,
            control: {
              ...control,
              invitation: { ...invitation, greatestSecond },
            },
          });
        }),
      });
      expect(
        (yield* Effect.flip(run.pipe(Effect.provide(stale.layer)))).reason,
      ).toBe("conflict");
      expect(stale.writes).toEqual([]);
      expect(load(db).inventory).toEqual(inventory);
      expect(load(db).control.invitation?.greatestSecond).toBe(greatestSecond);
      yield* run.pipe(Effect.provide(operator(db).layer));
    }).pipe(Effect.scoped),
  ));

const failedRestore =
  "BEFORE INSERT ON dispatch_ready BEGIN SELECT RAISE(IGNORE); END";
for (const {
  failure,
  trigger,
  stopAfter = "record-invite",
  elapsed = 10,
  state = "serving",
  phase = "reserved",
  storedSecond = elapsed,
} of [
  { failure: "failed readiness insert", trigger: failedRestore },
  {
    failure: "failed restoration after a refusal",
    trigger: failedRestore,
    elapsed: 600,
    state: "staged" as const,
  },
  {
    failure: "ignored serving update",
    trigger:
      "BEFORE UPDATE OF data ON installation BEGIN SELECT RAISE(IGNORE); END",
    state: "staged" as const,
  },
  {
    failure: "unconfirmed completion",
    trigger: failedRestore,
    stopAfter: "record-serve",
    phase: "complete" as const,
  },
  {
    failure: "clock rollback during the serving update",
    trigger: `AFTER UPDATE OF data ON installation
     WHEN json_extract(NEW.data, '$.inventory.resources.gateway.state') = 'serving'
     BEGIN UPDATE installation SET greatest = 1800000000; END`,
    storedSecond: 0,
  },
])
  test(failure + " freezes progress across restart", () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const clock = yield* TestClock.make();
        yield* clock.setTime(1_800_000_000_000);
        const run = provisionInstallation(target, yield* initial).pipe(
          Effect.provideService(Clock.Clock, clock),
        );
        const held = operator(db, { stopAfter });
        yield* Effect.flip(run.pipe(Effect.provide(held.layer)));
        db.run("CREATE TRIGGER lose_confirmation " + trigger);
        yield* clock.setTime(1_800_000_000_000 + elapsed * 1000);
        const lost = operator(db, {
          stopAfter: phase === "complete" ? "record-complete" : "serve",
        });
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(lost.layer)))).reason,
        ).toBe("evidence");
        expect(lost.writes).toEqual([]);
        const actual = load(db);
        expect(actual.inventory.resources.gateway?.state).toBe(state);
        expect(actual.control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(1_800_000_000 + storedSecond),
        );
        expect(actual.inventory.journal?.phase).toBe(phase);
        using reopened = Database.deserialize(db.serialize());
        reopened.run("DROP TRIGGER lose_confirmation");
        yield* clock.setTime(1_800_000_001_000);
        const retry = operator(reopened);
        expect(
          (yield* Effect.flip(run.pipe(Effect.provide(retry.layer)))).reason,
        ).toBe("evidence");
        expect(retry.writes).toEqual([]);
        expect(load(reopened)).toEqual(actual);
      }).pipe(Effect.scoped),
    ),
  );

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
            frozen.query("SELECT id FROM dispatch_ready").get(),
          ).toBeNull();
        }).pipe(Effect.scoped),
      ),
  );
