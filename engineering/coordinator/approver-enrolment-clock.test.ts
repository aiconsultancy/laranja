import { expect, test } from "bun:test";

import {
  Cause,
  Clock,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Option,
} from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import { atClaimDispatch } from "../../tests/first-owner-fixture.ts";
import {
  fresh,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import { handoff } from "../../tests/provision-owner-fixture.ts";
import { trackedKeyOptions } from "../../tests/site-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import { enrolApprover } from "./approver-enrolment.ts";

const withSamples = (
  clock: Clock.Clock,
  sample: () => number,
  monotonic = () => clock.monotonicTimeNanosUnsafe(),
) =>
  Effect.provideService(Clock.Clock, {
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.sync(monotonic),
    monotonicTimeNanosUnsafe: monotonic,
    sleep: (duration) => clock.sleep(duration),
    currentTimeMillis: Effect.sync(sample),
    currentTimeMillisUnsafe: sample,
  });

test("verified observations at and after signature verification survive rollback and retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const samples of [
        [95, 5],
        [95, 2],
        [5, 95, 5],
        [5, 5, 95, 5],
        [5, 5, 5, 95, 5],
        [5, 5, 5, 5, 5, 95],
      ]) {
        using db = fresh();
        const { now, host, visitor, clock, run, confirm, recorded } =
          yield* setup(db);
        let i = 0;
        const sample = () => (now + (samples[i++] ?? 5)) * 1000;
        const attempt = enrolApprover(host, confirm()).pipe(
          Effect.provideContext(visitor),
          withSamples(clock, sample),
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

test("matching edits to the live claim and registration cannot change the retained owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, run, registration, confirm, signIn } = yield* setup(db);
      Object.assign(registration.nomination.owner, { boundAt: now - 1 });
      db.run(
        "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
        [now - 1],
      );
      const changed = confirm(yield* signIn());
      expect((yield* Effect.flip(run(changed))).status).toBe(503);
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      expect(db.query("SELECT id FROM quarantine").get()).toBeTruthy();
      db.run(
        "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
        [now],
      );
      using restart = db.reopen();
      expect(() => readReady(restart)).toThrow();
    }).pipe(Effect.scoped),
  ));

test("a changed receipt and matching changed owner cannot override the original binding", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, run, recorded, registration } = yield* setup(db);
      yield* run();
      Object.assign(registration.nomination.owner, { boundAt: now - 1 });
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

test("a future signed not-before cannot conceal an expired permission on retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, clock, run, confirm, signIn, recorded } = yield* setup(db);
      yield* clock.setTime((now + 95) * 1000);
      const future = confirm(yield* signIn({ nbf: now + 120 }));
      expect((yield* Effect.flip(run(future))).status).toBe(403);
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 95),
      );
      yield* clock.setTime((now + 5) * 1000);
      expect((yield* Effect.flip(run())).status).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("signed time refusals retain the operator sample after delayed key lookup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const reason of ["nbf", "expired", "future-iat"]) {
        using db = fresh();
        const { now, clock, run, signIn, confirm, recorded, host, visitor } =
          yield* setup(db);
        const jwt = yield* signIn(
          reason === "nbf"
            ? { nbf: now + 6 }
            : reason === "expired"
              ? { exp: now + 5 }
              : { iat: now + 100 },
        );
        let seconds = 5;
        const verify = verifier(
          {
            ...trackedKeyOptions,
            [customFetch]: (url) => {
              seconds = 95;
              return trackedKeyOptions[customFetch](url);
            },
          },
          "tracked",
        );
        db.run("CREATE TEMP TABLE admissions (ready INTEGER)");
        db.run(`CREATE TEMP TRIGGER count_admissions AFTER UPDATE OF ready ON dispatch_ready
          BEGIN INSERT INTO admissions VALUES (NEW.ready); END`);
        const attempt = enrolApprover(
          {
            ...host,
            verify: (policy, request, retain) =>
              verify(policy, request, (before, after) => {
                // Both observations must precede the in-memory attestation.
                seconds = 5;
                retain?.(before, after);
              }),
          },
          confirm(jwt),
        ).pipe(
          Effect.provideContext(visitor),
          withSamples(clock, () => (now + seconds) * 1000),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(403);
        expect(
          db.query("SELECT ready FROM admissions ORDER BY rowid").all(),
        ).toEqual([{ ready: 0 }, { ready: 1 }]);
        expect(readReady(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + 95),
        );
        yield* clock.setTime((now + 6) * 1000);
        const retry = reason === "nbf" ? confirm(jwt) : confirm();
        expect((yield* Effect.flip(run(retry))).status).toBe(409);
        expect(recorded(db)).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test(
  "the bounded signing-key lookup aborts before any clock advance or insert",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run } = yield* setup(db);
        const before = readReady(db);
        const execute = Effect.runPromiseWith(yield* Effect.context<never>());
        let keyRequest: AbortSignal | undefined;
        const verify = verifier(
          {
            ...trackedKeyOptions,
            [customFetch]: (_, { signal }) => {
              keyRequest = signal;
              return execute(Effect.never, { signal });
            },
          },
          "tracked",
        );
        expect((yield* Effect.flip(run(undefined, { verify }))).status).toBe(
          403,
        );
        expect(keyRequest?.aborted).toBe(true);
        expect(readReady(db)).toEqual(before);
        expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      }).pipe(Effect.scoped),
    ),
  15_000,
);

test("cancellation during key retrieval preserves verified time but never submits", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [seconds, after, denial] of [
        [5, 5, false],
        [95, 5, false],
        [95, 5, true],
        [5, 95, true],
      ] as const) {
        using db = fresh();
        const { now, clock, run, recorded, host, signIn, confirm, visitor } =
          yield* setup(db);
        const input = denial
          ? confirm(yield* signIn({ nbf: now + 120 }))
          : confirm();
        const entered = yield* Deferred.make<void>();
        const release = yield* Deferred.make<void>();
        const execute = Effect.runPromiseWith(yield* Effect.context<never>());
        const verify = verifier(
          {
            ...trackedKeyOptions,
            [customFetch]: (url, options) =>
              execute(
                Effect.gen(function* () {
                  yield* Deferred.succeed(entered, undefined);
                  yield* Deferred.await(release);
                  options.signal?.throwIfAborted();
                  return yield* Effect.promise(() =>
                    trackedKeyOptions[customFetch](url),
                  );
                }),
              ),
          },
          "tracked",
        );
        // Move the wall clock independently of the verification deadline.
        let wall: number = seconds;
        let submitted = false;
        const observations: number[] = [];
        const task = yield* enrolApprover(
          {
            ...host,
            verify: (policy, request, retain) =>
              verify(policy, request, (before, after) => {
                observations.push(before, after);
                retain?.(before, after);
              }),
            insertIfCurrent(...args) {
              submitted = true;
              return host.insertIfCurrent(...args);
            },
          },
          input,
        ).pipe(
          Effect.provideContext(visitor),
          withSamples(clock, () => (now + wall) * 1000),
          Effect.forkChild,
        );
        yield* Deferred.await(entered);
        task.interruptUnsafe();
        wall = after;
        yield* Deferred.succeed(release, undefined);
        const exit = yield* Fiber.await(task);
        expect(
          Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
        ).toBe(true);
        expect(submitted).toBe(false);
        expect(observations).toEqual([
          (now + seconds) * 1000,
          (now + after) * 1000,
        ]);
        const greatest = Math.max(seconds, after);
        expect(readReady(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + greatest),
        );
        expect(recorded(db)).toBeNull();
        yield* clock.setTime((now + 5) * 1000);
        if (greatest === 95)
          expect((yield* Effect.flip(run())).status).toBe(409);
      }
    }).pipe(Effect.scoped),
  ));

test("expiry at SQLite write lock acquisition refuses the insert and retains the time", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const failReadiness of [false, true]) {
        using db = fresh();
        const { now, clock, host, visitor, confirm, run, recorded } =
          yield* setup(db);
        if (failReadiness)
          db.run(`CREATE TEMP TRIGGER fail_readiness BEFORE UPDATE OF ready ON dispatch_ready
            WHEN NEW.ready = 1 AND (SELECT greatest FROM installation) = ${now + 90}
            BEGIN SELECT RAISE(ABORT, 'readiness failed'); END`);
        const attempt = enrolApprover(host, confirm()).pipe(
          Effect.provideContext(visitor),
          atClaimDispatch(
            clock,
            now + 5,
            () => now + (db.inTransaction ? 90 : 5),
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(
          failReadiness ? 503 : 409,
        );
        if (failReadiness) {
          using restarted = db.reopen();
          expect(() => readReady(restarted)).toThrow();
          expect(
            restarted.query("SELECT greatest FROM installation").get(),
          ).toEqual({ greatest: now + 90 });
          expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        } else {
          expect(readReady(db).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + 90),
          );
          expect((yield* Effect.flip(run())).status).toBe(409);
          expect(recorded(db)).toBeNull();
        }
      }
    }).pipe(Effect.scoped),
  ));

test("a failed outer commit keeps readiness frozen even when the last guard sample rolls back", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const mode of ["refused", "inserted", "swallowed"]) {
        const refused = mode === "refused";
        let caught = false;
        using db = fresh();
        const { now, clock, host, visitor, confirm, recorded } =
          yield* setup(db);
        // The deferred constraint permits the savepoint and fails COMMIT.
        db.run("PRAGMA foreign_keys=ON");
        db.run(
          `CREATE TABLE fault (id INTEGER REFERENCES quarantine(id) DEFERRABLE INITIALLY DEFERRED)`,
        );
        const trigger = refused
          ? `UPDATE OF greatest ON installation WHEN NEW.greatest = ${now + 90}`
          : "INSERT ON enrolment";
        db.run(`CREATE TRIGGER fail_commit AFTER ${trigger}
          BEGIN INSERT INTO fault VALUES (1); END`);
        const attempt = enrolApprover(
          {
            ...host,
            insertIfCurrent(receipt) {
              if (mode !== "swallowed") return host.insertIfCurrent(receipt);
              caught = Option.isNone(
                Option.liftThrowable(host.insertIfCurrent)(receipt),
              );
              return true;
            },
          },
          confirm(),
        ).pipe(
          Effect.provideContext(visitor),
          atClaimDispatch(
            clock,
            now + 5,
            () => now + (refused && db.inTransaction ? 90 : 5),
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(caught).toBe(mode === "swallowed");
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT greatest FROM installation").get(),
        ).toEqual({ greatest: now + 5 });
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        expect(() => recorded(restarted)).toThrow();
      }
    }).pipe(Effect.scoped),
  ));

test("a swallowed guard exception leaves the submission uncertain", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, host, visitor, clock, confirm } = yield* setup(db);
      let at = now + 5;
      let caught = false;
      const attempt = enrolApprover(
        {
          ...host,
          insertIfCurrent(receipt) {
            db.run("INSERT INTO quarantine VALUES(1)");
            at++;
            caught = Option.isNone(
              Option.liftThrowable(host.insertIfCurrent)(receipt),
            );
            return false;
          },
        },
        confirm(),
      ).pipe(
        Effect.provideContext(visitor),
        atClaimDispatch(clock, now + 5, () => at),
      );
      expect((yield* Effect.flip(attempt)).status).toBe(503);
      expect(caught).toBe(true);
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("retain the original nomination for independent recovery after replacement", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, registration, hostFor, host } = yield* setup(db);
      const retained = hostFor(db, structuredClone(registration));
      const receipt = yield* run();
      Object.assign(registration.nomination, { id: "c".repeat(32) });
      expect(host.recorded).toThrow();
      expect(retained.recorded()).toEqual(receipt);
    }).pipe(Effect.scoped),
  ));

test("the verifier must confirm the exact pair of samples once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const fault of ["omitted", "duplicate", "before", "after"]) {
        using db = fresh();
        const { host, run, recorded, now } = yield* setup(db);
        const attempt = run(undefined, {
          verify: (raw, request, attest) =>
            host.verify(raw, request, (before, after) => {
              if (fault === "omitted") return;
              if (fault === "duplicate") attest?.(before, after);
              attest?.(
                before + Number(fault === "before"),
                after + Number(fault === "after"),
              );
            }),
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(() => recorded(db)).toThrow();
        expect(db.query("SELECT greatest FROM installation").get()).toEqual({
          greatest: now,
        });
        expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

for (const stage of [
  "verification",
  "verified",
  "inventory",
  "receipt",
  "guard",
  "last",
]) {
  test(
    "an unrecordable operator sample freezes enrolment across restart at " +
      stage,
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          for (const invalid of [
            10_000_000_000_000,
            Infinity,
            "throw",
            "fraction",
          ] as const) {
            using db = fresh();
            const {
              host,
              visitor,
              clock,
              now,
              reader,
              original,
              hostFor,
              confirm,
              at,
            } = yield* setup(db);
            let current = "verification";
            let sampled = false;
            const verify = verifier(
              {
                ...trackedKeyOptions,
                [customFetch]: (url) => {
                  current = "verified";
                  return trackedKeyOptions[customFetch](url);
                },
              },
              "tracked",
            );
            const attempt = enrolApprover(
              {
                ...host,
                verify: (...args) =>
                  verify(...args).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        current = "inventory";
                      }),
                    ),
                  ),
                insertIfCurrent(...args) {
                  current = "guard";
                  return host.insertIfCurrent(...args);
                },
              },
              confirm(),
            ).pipe(
              Effect.provideService(InstallationReader, {
                ...reader,
                read(input) {
                  current = "receipt";
                  return reader.read(input);
                },
              }),
              Effect.provideContext(visitor),
              withSamples(clock, () => {
                const point = current;
                if (point === "guard") current = "last";
                if (point !== stage || sampled) return (now + 5) * 1000;
                sampled = true;
                if (invalid === "throw") throw new Error("clock");
                return invalid === "fraction"
                  ? (now + 5) * 1000 + 0.5
                  : invalid;
              }),
            );
            expect((yield* Effect.flip(attempt)).status).toBe(503);
            expect(sampled).toBe(true);
            using restarted = db.reopen();
            expect(
              restarted.query("SELECT ready FROM dispatch_ready").get(),
            ).toEqual({ ready: 0 });
            const resumed = yield* handoff(restarted, original);
            const retry = enrolApprover(
              hostFor(restarted, undefined, resumed.receipts),
              confirm(),
            ).pipe(
              Effect.provideContext(yield* Layer.build(resumed.visitor)),
              at,
            );
            expect((yield* Effect.flip(retry)).status).toBe(503);
            expect(
              restarted.query("SELECT id FROM enrolment").get(),
            ).toBeNull();
          }
        }).pipe(Effect.scoped),
      ),
  );
}

test("an invalid initial clock stops even an unsigned or stalled lookup before any key retrieval", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const token of ["bad", "stalled"]) {
        for (const sample of [
          999_999_999_999, 10_000_000_000_000, 1_900_000_000_000.5,
        ]) {
          using db = fresh();
          const { clock, visitor, host, confirm, now, signIn } =
            yield* setup(db);
          let keys = false;
          const execute = Effect.runPromiseWith(yield* Effect.context<never>());
          const verify = verifier(
            {
              ...trackedKeyOptions,
              [customFetch]: (url, options) => {
                keys = true;
                if (token === "stalled")
                  return execute(Effect.never, {
                    signal: options.signal,
                  });
                return trackedKeyOptions[customFetch](url);
              },
            },
            "tracked",
          );
          const valid = yield* signIn();
          const attempt = enrolApprover(
            { ...host, verify },
            confirm(token === "bad" ? valid + "a" : valid),
          ).pipe(
            Effect.provideContext(visitor),
            withSamples(clock, () => sample),
          );
          expect((yield* Effect.flip(attempt)).status).toBe(503);
          expect(keys).toBe(false);
          using restart = db.reopen();
          expect(
            restart.query("SELECT ready FROM dispatch_ready").get(),
          ).toEqual({ ready: 0 });
          expect(
            restart.query("SELECT greatest FROM installation").get(),
          ).toEqual({ greatest: now });
          expect(restart.query("SELECT id FROM enrolment").get()).toBeNull();
        }
      }
    }).pipe(Effect.scoped),
  ));

test("a lost verification before durable retention leaves the prior watermark unusable on restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of ["key", "sampled", "advanced"]) {
        using db = fresh();
        const { clock, visitor, host, hostFor, confirm, now, original, at } =
          yield* setup(db);
        let stopped = false;
        const stop = () => {
          expect(db.inTransaction).toBe(false);
          expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
            ready: 0,
          });
          stopped = true;
          throw new Error("lost operator");
        };
        let seconds = 5;
        const verify = verifier(
          {
            ...trackedKeyOptions,
            [customFetch]: (url) => {
              if (stage === "key") {
                expect(db.inTransaction).toBe(false);
                expect(
                  db.query("SELECT ready FROM dispatch_ready").get(),
                ).toEqual({ ready: 0 });
                stopped = true;
                db.close();
                throw new Error("lost connection");
              }
              seconds = 95;
              return trackedKeyOptions[customFetch](url);
            },
          },
          "tracked",
        );
        const attempt = enrolApprover(
          {
            ...host,
            beginVerification(...args) {
              const session = host.beginVerification(...args);
              return { ...session, commit: stop };
            },
            verify: (policy, request, attest) =>
              verify(policy, request, (before, after) => {
                expect(after).toBe((now + 95) * 1000);
                if (stage === "sampled") stop();
                attest?.(before, after);
              }),
          },
          confirm(),
        ).pipe(
          Effect.provideContext(visitor),
          withSamples(clock, () => {
            expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
              ready: 0,
            });
            return (now + seconds) * 1000;
          }),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(stopped).toBe(true);
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(
          restarted.query("SELECT greatest FROM installation").get(),
        ).toEqual({ greatest: stage === "advanced" ? now + 95 : now });
        const resumed = yield* handoff(restarted, original);
        const retry = enrolApprover(
          hostFor(restarted, undefined, resumed.receipts),
          confirm(),
        ).pipe(Effect.provideContext(yield* Layer.build(resumed.visitor)), at);
        expect((yield* Effect.flip(retry)).status).toBe(503);
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a stalled inventory read releases the operator gate after thirty seconds", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, reader, visitor, host, confirm, at, run, recorded } =
        yield* setup(db);
      const entered = yield* Deferred.make<void>();
      const attempt = enrolApprover(host, confirm()).pipe(
        Effect.provideService(InstallationReader, {
          ...reader,
          read: () =>
            Deferred.succeed(entered, undefined).pipe(
              Effect.andThen(Effect.never),
            ),
        }),
        Effect.provideContext(visitor),
        at,
        Effect.flip,
      );
      const task = yield* Effect.forkChild(attempt);
      yield* Deferred.await(entered);
      yield* clock.adjust(30_000);
      expect((yield* Fiber.join(task)).status).toBe(503);
      expect(recorded(db)).toBeNull();
      expect((yield* run()).action).toBe("EnrolApprover");
    }).pipe(Effect.scoped),
  ));

test("the verification deadline releases the gate with dispatch stopped and late callbacks powerless", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const early of [false, true]) {
        using db = fresh();
        const { run, now, clock } = yield* setup(db);
        const entered = yield* Deferred.make<void>();
        const verify = verifier(trackedKeyOptions, "tracked");
        let late: () => void = () => {
          throw new Error("no signed observations");
        };
        const task = yield* run(undefined, {
          verify: (policy, request, attest) =>
            verify(policy, request, (before, after) => {
              late = () => attest?.(before, after);
              if (early) late();
            }).pipe(
              Effect.tap(() => Deferred.succeed(entered, undefined)),
              Effect.andThen(Effect.never),
            ),
        }).pipe(Effect.flip, Effect.forkChild);
        // Key retrieval and the signature check completed. The local
        // verifier has yet to return its final verdict to the operator.
        yield* Deferred.await(entered);
        yield* clock.adjust(10_000);
        expect((yield* Fiber.join(task)).status).toBe(503);
        late();
        expect((yield* Effect.flip(run())).status).toBe(503);
        using resumed = db.reopen();
        late();
        expect(resumed.query("SELECT ready FROM dispatch_ready").get()).toEqual(
          { ready: 0 },
        );
        expect(
          resumed.query("SELECT greatest FROM installation").get(),
        ).toEqual({ greatest: now });
        expect(resumed.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("synchronous verification cannot outlast a stopped wall clock or reverse the monotonic deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const elapsed of [-1n, 10_000_000_000n]) {
        using db = fresh();
        const { visitor, host, confirm, clock, now } = yield* setup(db);
        let monotonic = 0n;
        const attempt = enrolApprover(
          {
            ...host,
            verify: (...args) =>
              host.verify(...args).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    monotonic = elapsed;
                  }),
                ),
              ),
          },
          confirm(),
        ).pipe(
          Effect.provideContext(visitor),
          withSamples(
            clock,
            () => (now + 5) * 1000,
            () => monotonic,
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        using resumed = db.reopen();
        expect(resumed.query("SELECT ready FROM dispatch_ready").get()).toEqual(
          { ready: 0 },
        );
        expect(resumed.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("an unavailable verifier after the signature check cannot restore readiness", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { host, run, now } = yield* setup(db);
      const attempt = run(undefined, {
        verify: (...args) =>
          host
            .verify(...args)
            .pipe(
              Effect.andThen(Effect.fail(new Response(null, { status: 503 }))),
            ),
      });
      expect((yield* Effect.flip(attempt)).status).toBe(503);
      using resumed = db.reopen();
      expect(resumed.query("SELECT ready FROM dispatch_ready").get()).toEqual({
        ready: 0,
      });
      expect(resumed.query("SELECT greatest FROM installation").get()).toEqual({
        greatest: now,
      });
      expect(resumed.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("a synchronous inventory result must arrive within its monotonic deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const elapsed of [30_000_000_000n, 31_000_000_000n]) {
        using db = fresh();
        const { visitor, host, reader, confirm, clock, now, run } =
          yield* setup(db);
        let monotonic = 0n;
        let submitted = false;
        const attempt = enrolApprover(
          {
            ...host,
            insertIfCurrent(...args) {
              submitted = true;
              return host.insertIfCurrent(...args);
            },
          },
          confirm(),
        ).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read: (input) =>
              reader.read(input).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    // Return before the timer callback can run.
                    monotonic = elapsed;
                  }),
                ),
              ),
          }),
          Effect.provideContext(visitor),
          withSamples(
            clock,
            () => (now + (monotonic > 30_000_000_000n ? 95 : 5)) * 1000,
            () => monotonic,
          ),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        expect(monotonic).toBe(elapsed);
        expect(submitted).toBe(false);
        expect(host.recorded()).toBeNull();
        if (elapsed === 30_000_000_000n) {
          expect((yield* run()).action).toBe("EnrolApprover");
        } else {
          expect(readReady(db).control.invitation?.greatestSecond).toBe(
            InvitationWatermark.make(now + 95),
          );
          expect((yield* Effect.flip(run())).status).toBe(409);
        }
      }
    }).pipe(Effect.scoped),
  ));

for (const [index, stage] of [
  "Access start",
  "Access end",
  "inventory start",
  "inventory end",
].entries())
  test("a faulty monotonic clock keeps dispatch stopped at " + stage, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const fault of ["NaN", "throw", "backwards"]) {
          if (index === 0 && fault === "backwards") continue;
          using db = fresh();
          const { visitor, host, confirm, clock, now, original, hostFor, at } =
            yield* setup(db);
          let reads = 0;
          const monotonic = () => {
            if (reads++ < index) return 100n;
            if (fault === "throw") throw new Error("clock");
            // Exercise a runtime adapter violating its declared return type.
            const sample = { nanos: 99n };
            if (fault === "NaN") Object.assign(sample, { nanos: NaN });
            return sample.nanos;
          };
          const attempt = enrolApprover(host, confirm()).pipe(
            Effect.provideContext(visitor),
            withSamples(clock, () => (now + 5) * 1000, monotonic),
          );
          expect((yield* Effect.flip(attempt)).status).toBe(503);
          expect(reads).toBe(index + 1);
          using restarted = db.reopen();
          expect(
            restarted.query("SELECT ready FROM dispatch_ready").get(),
          ).toEqual({ ready: 0 });
          const resumed = yield* handoff(restarted, original);
          const retry = enrolApprover(
            hostFor(restarted, undefined, resumed.receipts),
            confirm(),
          ).pipe(
            Effect.provideContext(yield* Layer.build(resumed.visitor)),
            at,
          );
          expect((yield* Effect.flip(retry)).status).toBe(503);
          expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        }
      }).pipe(Effect.scoped),
    ),
  );

test("the enrolment verifier forwards both distinct samples on signed exp and nbf refusals", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const reason of ["exp", "nbf"]) {
        using db = fresh();
        const { now, clock, host, visitor, signIn, confirm, run } =
          yield* setup(db);
        const jwt = yield* signIn(
          reason === "exp" ? { exp: now + 5 } : { nbf: now + 100 },
        );
        const samples = [(now + 5) * 1000, (now + 95) * 1000];
        let count = 0;
        const attempt = enrolApprover(host, confirm(jwt)).pipe(
          Effect.provideContext(visitor),
          withSamples(clock, () => samples[count++] ?? NaN),
        );
        expect((yield* Effect.flip(attempt)).status).toBe(403);
        expect(count).toBe(2);
        expect(readReady(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + 95),
        );
        expect((yield* Effect.flip(run())).status).toBe(409);
        expect(host.recorded()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));
