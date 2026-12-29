import { expect } from "bun:test";
import { deepStrictEqual, ok, strictEqual } from "node:assert";

import { Clock, Effect, Layer, Option, Ref, Schema, Semaphore } from "effect";
import { TestClock } from "effect/testing";

import { sha } from "../src/hosts/build.ts";
import {
  firstOwnerKey,
  InstallableOwnerRecord,
  InvitationOperator,
  InvitationTime,
  InvitationWatermark,
  OwnerControl,
} from "../src/hosts/first-owner.ts";
import { InstallationReader } from "../src/hosts/installation.ts";
import { provisionInstallation } from "../src/hosts/provision-installation.ts";
import {
  InstallationVerifier,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { pin, target } from "./installation-fixture.ts";
import {
  beginDispatch,
  holdReplay,
  initialFor,
  load,
  operator,
  quarantine,
  readReady,
} from "./provision-installation-fixture.ts";
import type { InstallationJournal } from "./provision-journal.ts";
import { authorize, sign } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

type Snapshot = ReturnType<typeof readReady>;
const codec = Schema.fromJsonString(InstallableOwnerRecord);
const encode = Schema.encodeOption(codec);
const decode = Schema.decodeOption(codec, { onExcessProperty: "error" });

// Keep the original installer receipt independent of the mutable owner record.
// Only the decision and the watermark can change after handoff.
export function retained(snapshot: Snapshot, original: Snapshot) {
  ok(original.control.invitation);
  const { invitation } = snapshot.control;
  ok(invitation);
  const { record, greatestSecond, reservation } = invitation;
  deepStrictEqual(snapshot, {
    ...original,
    control: {
      ...original.control,
      invitation: { ...original.control.invitation, record, greatestSecond },
    },
  });
  deepStrictEqual(record.reservation, reservation);
  const retainedRecord = original.control.invitation.record;
  if (retainedRecord.state !== "pending")
    deepStrictEqual(record, retainedRecord);
  ok(greatestSecond >= reservation.openedAt);
  ok(greatestSecond >= original.control.invitation.greatestSecond);
  if (record.state === "claimed") ok(greatestSecond >= record.boundAt);
}

// One trusted operator takes custody before opening claims and independently
// retains the original receipt. A restored image is comparison evidence only.
// Never open it, attach it, or copy it over the authoritative database.
export function takeCustody(db: InstallationJournal, original: Snapshot) {
  strictEqual(original.control.checkpoint?.through, "complete");
  strictEqual(original.control.invitation?.record.state, "pending");
  readReady(db, (current) => {
    retained(current, original);
    deepStrictEqual(current, original);
  });
  const held = db.transfer();
  return {
    resume(image: Uint8Array) {
      const current = held.attach("manual-comparison");
      try {
        readReady(current, (snapshot) => {
          retained(snapshot, original);
          ok(current.serialize().equals(image));
        });
        return current;
      } catch (error) {
        current.retire();
        throw error;
      }
    },
    // An operator diagnosis, including after a freeze. Like normal reads,
    // a failed open withdraws admission and corrupt data can quarantine.
    inspect() {
      using current = held.attach("manual-comparison");
      return {
        snapshot: load(current),
        admitted: current.admitted(),
        quarantined: current.query("SELECT id FROM quarantine").get() !== null,
        ready:
          current
            .query("SELECT id FROM dispatch_ready WHERE ready = 1")
            .get() !== null,
      };
    },
    [Symbol.dispose]() {
      held[Symbol.dispose]();
    },
  };
}

// SQLite TEXT can contain malformed UTF-8. A lossy conversion by the
// driver would make different bytes look like the same signed nomination.
function enrolmentBytes(db: InstallationJournal) {
  const row = db
    .query<{ kind: string; bytes: Uint8Array }, []>(
      "SELECT typeof(data) AS kind, CAST(data AS BLOB) AS bytes FROM enrolment WHERE id=1",
    )
    .get();
  if (!row) return undefined;
  ok(row.kind === "text");
  return row.bytes;
}

export function assertEnrolmentSlot(
  db: InstallationJournal,
  expected: string | undefined,
) {
  const stored = enrolmentBytes(db);
  if (expected === undefined) ok(stored === undefined);
  else ok(stored && Buffer.from(expected, "utf8").equals(stored));
}

// Diagnostic reads have no independent baseline.
export function enrolmentSlot(db: InstallationJournal) {
  const bytes = enrolmentBytes(db);
  return (
    bytes &&
    new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes)
  );
}

export const handoff = Effect.fnUntraced(function* (
  db: InstallationJournal,
  original: Snapshot,
  measure: () => typeof pin = () => pin,
) {
  strictEqual(original.control.checkpoint?.through, "complete");
  ok(original.control.invitation);
  const { reservation } = original.control.invitation;
  const validateRead = (snapshot: Snapshot) => retained(snapshot, original);
  const installer = operator(db, { validateRead, release: measure(), measure });
  const read = () => {
    const snapshot = readReady(db, validateRead);
    const { invitation } = snapshot.control;
    ok(invitation);
    return { snapshot, invitation };
  };
  const claimed = original.control.invitation.record.state === "claimed";
  // Only an enrolment holds this baseline, from admission to readback.
  // Undefined inside the record means the supervisor expects no receipt.
  let enrolment: { readonly prior: string | undefined } | undefined;
  const enter = () => {
    try {
      const { snapshot, invitation } = read();
      return {
        snapshot,
        invitation,
        enrolment,
        ...beginDispatch(db, snapshot),
      };
    } catch (error) {
      // The claimed installation must stop on uncertain admission at
      // verification, before inventory and at final dispatch.
      if (claimed && db.admitted()) quarantine(db);
      throw error;
    }
  };
  const reader = yield* InstallationReader.pipe(
    Effect.provide(installer.layer),
  );
  const assertJournal = (journal: InstallationJournal, expected: Snapshot) => {
    ok(journal === db && db.admitted());
    deepStrictEqual(original, expected);
  };
  const operatorGate = yield* Semaphore.make(1);
  type Prepared = {
    readonly data: string;
    readonly guard: () => boolean;
    readonly confirmInsert: () => void;
    state: "prepared" | "attempted" | "inserted";
  };
  type Session = ReturnType<typeof enter> & { receipt?: Prepared };
  let active: Session | undefined;
  // All non-inserting outcomes restore readiness through the same check,
  // including refusals before preparation and time-only verification.
  const restore = (session: Session) => {
    ok(!db.inTransaction);
    if (!session.enrolment) return session.commit();
    ok(session.enrolment === enrolment);
    const { prior } = session.enrolment;
    try {
      db.transaction(() => {
        assertEnrolmentSlot(db, prior);
        session.commit();
        assertEnrolmentSlot(db, prior);
      }).immediate();
    } catch (error) {
      // Preserve the stop even if a later read sees the original bytes.
      quarantine(db);
      throw error;
    }
  };
  const time = InvitationTime.of({
    exclusive(run) {
      const session: Session = enter();
      active = session;
      try {
        const result = run((observed) => {
          strictEqual(active, session);
          active = undefined;
          const greatest = session.advance(observed);
          active = session;
          return greatest;
        });
        // A writer that swallowed a pre-guard failure consumed the session
        // without inserting. Never report that uncertainty as a conflict.
        const { receipt } = session;
        if (receipt && !active) ok(receipt.state === "inserted");
        if (active) {
          active = undefined;
          ok(receipt?.state !== "inserted");
          restore(session);
        }
        return result;
      } finally {
        active = undefined;
      }
    },
  });
  const store: typeof OwnerControl.Service.store = {
    async get(key) {
      strictEqual(key, firstOwnerKey);
      const { invitation } = read();
      const value = Option.getOrThrow(encode(invitation.record));
      const { buffer } = new TextEncoder().encode(value);
      return {
        etag: sha(value),
        size: buffer.byteLength,
        text: async () => value,
        arrayBuffer: async () => buffer,
      };
    },
    submitNow(key, value, etag, guard) {
      strictEqual(key, firstOwnerKey);
      ok(active);
      const { snapshot, invitation, commit } = active;
      const record = Option.getOrThrow(decode(value));
      ok(record.state !== "pending");
      deepStrictEqual(record.reservation, reservation);
      const prior = Option.getOrThrow(encode(invitation.record));
      const matches =
        invitation.record.state === "pending" && sha(prior) === etag;
      const update = db.query<never, [string, string]>(
        `UPDATE installation SET data = json_set(data, '$.control.invitation.record', json(?))
         WHERE json_extract(data, '$.control.invitation.record') = ?`,
      );
      const mutation = matches
        ? {
            submit: () => strictEqual(update.run(value, prior).changes, 1),
            expected: {
              ...snapshot,
              control: {
                ...snapshot.control,
                invitation: { ...invitation, record },
              },
            },
          }
        : undefined;
      if (!guard()) return undefined;
      ok(!active.receipt);
      // A caller can catch a write failure. Never follow it with the
      // time-only commit that would otherwise clear the durable stop.
      active = undefined;
      commit(mutation);
      return { completion: Promise.resolve(matches ? "applied" : "conflict") };
    },
  };
  const shared = Layer.merge(
    Layer.succeed(InvitationTime, time),
    Layer.succeed(InstallationReader, reader),
  );
  return {
    // A trusted operator receipt shares the active dispatch transaction
    // and its final readiness checks. Never expose this to a visitor.
    receipts: {
      // One operator per handed-off journal. No SQLite transaction stays
      // open across verification. A dead operator leaves readiness off.
      exclusive<A, E, R>(
        effect: Effect.Effect<A, E, R>,
        retained: () => string | undefined,
      ) {
        // Read after acquiring the permit so a queued replay sees the winner.
        return operatorGate.withPermits(1)(
          Effect.acquireUseRelease(
            Effect.sync(() => {
              const prior = retained();
              const finish = holdReplay(db, validateRead);
              enrolment = { prior };
              return finish;
            }),
            () => effect,
            (finish) =>
              Effect.sync(() => {
                enrolment = undefined;
                finish?.();
              }),
          ),
        );
      },
      beginVerification(journal: InstallationJournal) {
        ok(db === journal && claimed && enrolment);
        const session = enter();
        // The verifier runs outside SQLite. It must not turn either
        // durable retention step into a savepoint owned by its caller.
        return {
          advance(second: number) {
            ok(!db.inTransaction && enrolment === session.enrolment);
            return session.advance(second);
          },
          commit() {
            restore(session);
          },
        };
      },
      assertJournal,
      assertBound(
        journal: InstallationJournal,
        clock: typeof time,
        binding: typeof store,
        expected: Snapshot,
      ) {
        assertJournal(journal, expected);
        ok(clock === time && binding === store);
      },
      prepareReceipt(
        journal: InstallationJournal,
        data: string,
        guard: () => boolean,
        confirmInsert: () => void,
      ) {
        ok(db === journal && claimed && active?.enrolment && !active.receipt);
        ok(!db.inTransaction);
        active.receipt = {
          data,
          guard,
          confirmInsert,
          state: "prepared",
        };
      },
      commit(journal: InstallationJournal, data: string) {
        ok(db === journal && active);
        // An ambient transaction would turn immediate() into a savepoint.
        // Leave the durable stop in place even if the caller catches this.
        if (db.inTransaction) {
          active = undefined;
          throw new Error("receipt writer requires its own transaction");
        }
        const session = active;
        const { receipt } = session;
        // No writer-supplied code runs inside the transaction. Only the
        // checks retained independently at preparation may run here.
        // The guard advances a savepoint. On a clean refusal, retain that
        // advance before restoring readiness in a separate transaction.
        try {
          ok(receipt?.state === "prepared" && receipt.data === data);
          ok(session.enrolment);
          const { prior } = session.enrolment;
          receipt.state = "attempted";
          const insert = db.prepare("INSERT INTO enrolment VALUES(1,?)");
          const inserted = db
            .transaction(() => {
              validateRead(load(db));
              assertEnrolmentSlot(db, prior);
              if (prior !== undefined) return false;
              // A new transaction after rollback also reports inTransaction.
              // Only this one can release the original savepoint.
              db.run("SAVEPOINT before_insert");
              const passed = receipt.guard();
              db.run("RELEASE before_insert");
              if (!passed) {
                assertEnrolmentSlot(db, undefined);
                return false;
              }
              // The primary key enforces the empty slot without another
              // read between the time guard and the insert.
              active = undefined;
              strictEqual(insert.run(receipt.data).changes, 1);
              db.run("SAVEPOINT after_insert");
              receipt.confirmInsert();
              db.run("RELEASE after_insert");
              session.commit();
              // The insert and readiness are still uncommitted.
              assertEnrolmentSlot(db, receipt.data);
              return true;
            })
            .immediate();
          if (inserted) receipt.state = "inserted";
          return inserted;
        } catch (error) {
          // A contradiction or uncertain write must not become a time-only
          // commit. Persist the stop outside the failed transaction.
          active = undefined;
          quarantine(db);
          throw error;
        }
      },
    },
    // All other probe inputs are fixed. Both pin checks and the probe
    // require admission and readiness even if the owner state is unchanged.
    epoch: () => (read().invitation.record.state === "pending" ? 1 : 2),
    installer,
    reader,
    time,
    visitor: Layer.merge(
      shared,
      Layer.succeed(
        OwnerControl,
        OwnerControl.of({ reservation, store, verify: authorize }),
      ),
    ),
    recovery: Layer.merge(
      shared,
      Layer.succeed(
        InvitationOperator,
        InvitationOperator.of({ reservation, store }),
      ),
    ),
  };
});

export const install = Effect.fnUntraced(function* (
  db: InstallationJournal,
  release: typeof pin = pin,
) {
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const clock = yield* TestClock.make();
  const at = Effect.provideService(Clock.Clock, clock);
  yield* clock.setTime((now - 60) * 1000);
  const provision = provisionInstallation(
    target,
    yield* initialFor(release),
  ).pipe(at);
  const measured = { release, measure: () => release };
  // Provisioning resumes after seeding. Its final clock is newer than the
  // opening second, so it supplies a meaningful floor for every handoff.
  const interrupted = operator(db, { ...measured, stopAfter: "invite" });
  expect(
    (yield* Effect.flip(provision.pipe(Effect.provide(interrupted.layer))))
      .reason,
  ).toBe("evidence");
  yield* clock.setTime((now - 30) * 1000);
  yield* provision.pipe(Effect.provide(operator(db, measured).layer));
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
  const { expected } = observedInstallation(
    reservation,
    now * 1000,
    release.cliDigest,
  );
  const probes = yield* Ref.make(0);
  const verify = (
    { epoch, visitor }: Effect.Success<ReturnType<typeof handoff>>,
    beforePin?: () => void,
  ) =>
    verifyInstallation(target).pipe(
      Effect.provideService(InstallationVerifier, {
        current: () => {
          beforePin?.();
          return { ...expected, epoch: epoch() };
        },
        probe: (_, probeId) =>
          Effect.map(Clock.currentTimeMillis, (time) => ({
            ...observedInstallation(reservation, time, release.cliDigest)
              .measurement,
            probeId,
            epoch: epoch(),
          })).pipe(Effect.tap(() => Ref.update(probes, (n) => n + 1))),
      }),
      Effect.provide(visitor),
      at,
    );
  return { original, now, clock, login, at, provision, verify, probes };
});
