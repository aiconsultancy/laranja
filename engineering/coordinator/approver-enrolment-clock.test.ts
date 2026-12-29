import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import {
  fresh,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import { enrolApprover } from "./approver-enrolment.ts";

test("verified observations at and after signature verification survive rollback and retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const samples of [
        [95, 5],
        [95, 2],
        [5, 95, 5],
        [5, 5, 95, 5],
        [5, 5, 5, 95, 5],
      ]) {
        using db = fresh();
        const { now, host, visitor, clock, run, confirm, recorded } =
          yield* setup(db);
        let i = 0;
        const sample = () => (now + (samples[i++] ?? 5)) * 1000;
        const attempt = enrolApprover(host, confirm()).pipe(
          Effect.provideContext(visitor),
          Effect.provideService(Clock.Clock, {
            currentTimeNanos: clock.currentTimeNanos,
            currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            sleep: (duration) => clock.sleep(duration),
            currentTimeMillis: Effect.sync(sample),
            currentTimeMillisUnsafe: sample,
          }),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(
          samples[1] === 2 ? 403 : 409,
        );
        expect(readReady(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + 95),
        );
        expect((yield* Effect.flip(run())).status).toBe(409);
        expect(recorded(db)).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a verified expiry racing quarantine returns unavailable without a late write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, host, run, confirm, signIn } = yield* setup(db);
      const expired = confirm(yield* signIn({ exp: now + 5 }));
      const attempt = run(expired, {
        verify: (...args) => {
          db.run("INSERT INTO quarantine VALUES(1)");
          return host.verify(...args);
        },
      });
      expect(
        (yield* Effect.flip(attempt).pipe(Effect.timeout("2 seconds"))).status,
      ).toBe(503);
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("a changed receipt and matching changed owner cannot override the original binding", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, run, recorded } = yield* setup(db);
      yield* run();
      const replace = (boundAt: number) => {
        db.run(
          "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
          [boundAt],
        );
        db.run(
          "UPDATE enrolment SET data=json_set(data,'$.nomination.owner.boundAt',?)",
          [boundAt],
        );
      };
      replace(now - 1);
      expect(() => recorded(db)).toThrow();
      expect(db.query("SELECT id FROM quarantine").get()).toBeTruthy();
      replace(now);
      using restarted = db.reopen();
      expect(() => recorded(restarted)).toThrow();
    }).pipe(Effect.scoped),
  ));
