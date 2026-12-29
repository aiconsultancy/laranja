import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { ok } from "node:assert";
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  renameSync,
  rmSync,
} from "node:fs";
import { dirname, join } from "node:path";

import { Effect, Layer, Option, Schema } from "effect";

import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import {
  fresh,
  load,
  readReady,
  save,
} from "../../tests/provision-installation-fixture.ts";
import {
  enrolmentSlot,
  handoff,
  retained,
} from "../../tests/provision-owner-fixture.ts";
import { childFaults } from "./approver-enrolment-child.ts";
import {
  CommitFrame,
  readCommit,
  superviseChild,
  beginEnrolment,
  setup,
} from "./approver-enrolment-fixture.ts";
import {
  inject,
  interruptEnrolment,
} from "./approver-enrolment-process-helpers.ts";
import { enrolApprover, EnrolmentReceipt } from "./approver-enrolment.ts";

test("a second admitted journal with identical bytes cannot resume the transferred enrolment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using seed = fresh();
      const { records, original } = yield* setup(seed);
      using custody = seed.transfer();
      using journal = custody.attach("manual-comparison");
      using other = fresh();
      const destination = other.filename;
      other.close();
      copyFileSync(journal.filename, destination);
      using copy = other.reopen();
      expect(readReady(copy)).toEqual(original);
      const { receipts } = yield* handoff(copy, original);
      const restart = yield* Effect.exit(
        beginEnrolment(copy, records, receipts),
      );
      expect(restart._tag).toBe("Failure");
      expect(copy.admitted()).toBe(false);
      using reopened = copy.reopen();
      expect(() => readReady(reopened)).toThrow();
      expect(readReady(journal)).toEqual(original);
      expect(enrolmentSlot(journal)).toBeUndefined();
    }).pipe(Effect.scoped),
  ));

test.each(["advanced clock", "occupied slot"])(
  "an inconsistent initial baseline quarantines and withdraws admission (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { records, original, now } = yield* setup(db);
        const { receipts } = yield* handoff(db, original);
        if (fault === "advanced clock")
          db.run("UPDATE installation SET greatest=?", [now + 1]);
        else db.run("INSERT INTO enrolment VALUES(1, '{}')");
        const restart = yield* Effect.exit(
          beginEnrolment(db, records, receipts),
        );
        expect(restart._tag).toBe("Failure");
        using reopened = db.reopen();
        expect(reopened.admitted()).toBe(false);
        expect(() => readReady(reopened)).toThrow();
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
      }).pipe(Effect.scoped),
    ),
);

test(
  "the child cannot receive replacement rules for the retained nomination",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, now } = yield* setup(seed);
        const approved = structuredClone(records);
        Object.assign(approved.registration.rules, {
          revoked: [approved.registration.nomination.nominee],
        });
        using custody = superviseChild(seed, approved);
        Object.assign(approved.registration.rules, { revoked: [] });
        Object.assign(approved.pin, { epoch: approved.pin.epoch + 1 });
        custody.launch("committed");
        expect(custody.reconcile()).toBe("withdrawn");
        expect(() => custody.launch("committed")).toThrow();
        using db = custody.attach();
        expect(db.admitted()).toBe(false);
        expect(enrolmentSlot(db)).toBeUndefined();
        expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
          ready: 1,
        });
        expect(load(db).control.invitation?.greatestSecond).toBe(
          InvitationWatermark.make(now + 5),
        );
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test("the recorded second respects the retained clock and the entire grant", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { records, now } = yield* setup(db);
      const { invitation } = records.original.control;
      ok(invitation);
      Object.assign(invitation, {
        greatestSecond: InvitationWatermark.make(now + 89),
      });
      for (const delta of [88, 89, 90]) {
        const data = yield* Schema.encodeEffect(
          Schema.fromJsonString(EnrolmentReceipt),
        )(
          yield* Schema.decodeEffect(EnrolmentReceipt)({
            action: "EnrolApprover",
            nomination: records.registration.nomination,
            authenticatedAt: now + 2,
            recordedAt: now + delta,
          }),
        );
        const wire = yield* Schema.encodeEffect(CommitFrame)({
          journal: records.journal,
          data,
        });
        expect(readCommit(wire, records)).toBe(delta === 89 ? data : undefined);
        const foreign = yield* Schema.encodeEffect(CommitFrame)({
          journal: { ...records.journal, file: "different" },
          data,
        });
        expect(readCommit(foreign, records)).toBeUndefined();
      }
    }).pipe(Effect.scoped),
  ));

test(
  "a deferred restart cannot use a closed attachment or retire its successor",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using prior = custody.attach();
        const { receipts } = yield* handoff(prior, original);
        const deferred = custody.resume(prior, receipts);
        prior.close();
        using current = custody.attach();
        expect((yield* Effect.exit(deferred))._tag).toBe("Failure");
        retained(readReady(current), original);
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test(
  "restoring readiness on a stopped guard attachment cannot permit a signed retry",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "guard");
        using db = custody.attach();
        const { receipts, visitor } = yield* handoff(db, original);
        const prior = yield* Effect.exit(custody.resume(db, receipts));
        expect(() => db.run("UPDATE dispatch_ready SET ready=1")).toThrow();
        inject(db, "UPDATE dispatch_ready SET ready=1");
        if (prior._tag === "Success") {
          const session = prior.value;
          yield* Effect.exit(
            enrolApprover(session.hostFor(db), session.confirm()).pipe(
              Effect.provideContext(yield* Layer.build(visitor)),
              at,
            ),
          );
        }
        expect(enrolmentSlot(db)).toBeUndefined();
        expect(prior._tag).toBe("Failure");
        expect(() => readReady(db)).toThrow();
        expect((yield* Effect.exit(custody.resume(db, receipts)))._tag).toBe(
          "Failure",
        );
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each([
  "marker",
  "host",
  "session",
  "readback",
  "registration",
  "installation",
  "nomination",
])(
  "failed inspection stays withdrawn even after restoring the evidence (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { receipts, visitor } = yield* handoff(db, original);
          const session = yield* custody.resume(db, receipts);
          const host = session.hostFor(db);
          ok(host.recorded());
          if (fault === "marker") {
            const marker = join(dirname(db.filename), "admitted");
            renameSync(marker, marker + ".hidden");
            expect(host.recorded).toThrow();
            renameSync(marker + ".hidden", marker);
          } else if (fault === "nomination") {
            const { nomination } = session.registration;
            const { id } = nomination;
            Object.assign(nomination, { id: "b".repeat(32) });
            expect(host.recorded).toThrow();
            Object.assign(nomination, { id });
          } else {
            inject(db, "UPDATE dispatch_ready SET ready=0");
            if (fault === "installation") expect(() => readReady(db)).toThrow();
            else if (fault === "session")
              expect(() => session.recorded(db)).toThrow();
            else if (fault === "readback") expect(host.readback).toThrow();
            else if (fault === "registration") {
              const retry = enrolApprover(host, session.confirm()).pipe(
                Effect.provideContext(yield* Layer.build(visitor)),
                at,
              );
              expect((yield* Effect.flip(retry)).status).toBe(503);
            } else expect(host.recorded).toThrow();
            inject(db, "UPDATE dispatch_ready SET ready=1");
          }
          expect(db.admitted()).toBe(false);
          if (fault !== "marker")
            expect(existsSync(join(dirname(db.filename), "admitted"))).toBe(
              false,
            );
          expect(host.recorded).toThrow();
          expect(() => readReady(db)).toThrow();
        }
        using current = custody.attach();
        expect(current.admitted()).toBe(false);
        expect(() => readReady(current)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test(
  "closing the attachment during a replay withdraws admission before releasing custody",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, at } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using db = custody.attach();
        const { receipts, reader, visitor } = yield* handoff(db, original);
        const session = yield* custody.resume(db, receipts);
        let admitted: boolean | undefined;
        const retry = enrolApprover(
          session.hostFor(db),
          session.confirm(),
        ).pipe(
          Effect.provideService(InstallationReader, {
            ...reader,
            read: (input) =>
              reader.read(input).pipe(
                Effect.tap(() => {
                  db.close();
                  using next = custody.attach();
                  admitted = next.admitted();
                  return Effect.die(new Error("lost attachment"));
                }),
              ),
          }),
          Effect.provideContext(yield* Layer.build(visitor)),
          at,
        );
        expect((yield* Effect.flip(retry)).status).toBe(503);
        expect(admitted).toBe(false);
        using reopened = custody.attach();
        expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["stop", "clock", "recorded", "readback"])(
  "a closed enrolment session cannot withdraw its successor (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using previous = custody.attach();
        const { receipts, time } = yield* handoff(previous, original);
        const host = (yield* custody.resume(previous, receipts)).hostFor(
          previous,
        );
        previous.close();
        using current = custody.attach();
        if (fault === "stop") expect(host.stop).toThrow();
        else if (fault === "recorded") expect(host.recorded).toThrow();
        else if (fault === "readback") expect(host.readback).toThrow();
        else expect(() => time.exclusive(() => undefined)).toThrow();
        retained(readReady(current), original);
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["delete", "edit"])(
  "a changed receipt stops reads on the next attachment before resume (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, now } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using raw = new Database(custody.filename, {
            readwrite: true,
            create: false,
          });
          if (fault === "delete") raw.run("DELETE FROM enrolment");
          else
            raw.run(
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
        }
        using freshAttachment = custody.attach();
        expect(() => readReady(freshAttachment)).toThrow();
        expect(freshAttachment.admitted()).toBe(false);
        expect(
          freshAttachment.query("SELECT id FROM quarantine").get(),
        ).toEqual({ id: 1 });
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["ready", "handoff"])(
  "receipt changes after opening withdraw the active attachment on its next ordinary read (%s)",
  (path) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, now } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { reader } = yield* handoff(db, original);
          const target =
            records.registration.nomination.owner.reservation.target;
          expect(yield* reader.read(target)).toEqual(original.inventory);
          const data = enrolmentSlot(db);
          ok(data);
          if (path === "ready") {
            inject(db, "DELETE FROM enrolment");
            expect(() => readReady(db)).toThrow();
          } else {
            inject(
              db,
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
            const result = yield* Effect.result(reader.read(target));
            ok(result._tag === "Failure");
            expect(result.failure.reason).toBe("reconcile");
          }
          inject(db, "INSERT OR REPLACE INTO enrolment VALUES(1,?)", [data]);
          expect(db.admitted()).toBe(false);
          expect(db.query("SELECT id FROM quarantine").get()).toEqual({
            id: 1,
          });
        }
        using current = custody.attach();
        expect(() => readReady(current)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["missing marker", "rebuilt frame"])(
  "recovery permanently withdraws admission after %s",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original, now } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { receipts } = yield* handoff(db, original);
          const marker = join(dirname(db.filename), "admitted");
          let supplied: { wire: string } | undefined;
          if (fault === "missing marker")
            renameSync(marker, marker + ".hidden");
          else {
            inject(
              db,
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
            const data = enrolmentSlot(db);
            ok(data);
            supplied = {
              wire: Option.getOrThrow(
                Schema.encodeOption(CommitFrame)({
                  journal: records.journal,
                  data,
                }),
              ),
            };
          }
          // Model an extra runtime argument from an obsolete caller.
          const legacyCall: (
            journal: typeof db,
            writer: typeof receipts,
            frame: typeof supplied,
          ) => ReturnType<typeof custody.resume> = custody.resume;
          const result = yield* Effect.exit(legacyCall(db, receipts, supplied));
          if (fault === "missing marker")
            renameSync(marker + ".hidden", marker);
          expect(result._tag).toBe("Failure");
        }
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(false);
        expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test(
  "a stale receipt writer withdraws admission even after a valid transfer",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        const stale = yield* handoff(seed, original);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const restart = yield* Effect.exit(
            custody.resume(db, stale.receipts),
          );
          expect(restart._tag).toBe("Failure");
          expect(db.admitted()).toBe(false);
        }
        using reopened = custody.attach();
        expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["deleted receipt", "matching initial image", "unexpected receipt"])(
  "a reset after commit withdraws admission before any other recovery call (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        {
          using db = custody.attach();
          const { receipts } = yield* handoff(db, original);
          if (fault !== "unexpected receipt")
            inject(db, "DELETE FROM enrolment");
          if (fault !== "deleted receipt") save(db, original);
          const reset = yield* Effect.exit(
            beginEnrolment(db, records, receipts),
          );
          expect(reset._tag).toBe("Failure");
        }
        using reopened = custody.attach();
        expect(() => readReady(reopened)).toThrow();
        expect(reopened.admitted()).toBe(false);
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each([
  ["verified", "normal"],
  ["gap", "normal"],
  ["verified", "timeout"],
  ["gap", "timeout"],
  ["committed", "unexpected exit"],
] as const)(
  "a changed owner quarantines a ready journal regardless of child evidence (%s, %s)",
  (phase, fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, now } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        expect(custody.launch(phase)).toEqual({
          signal: "SIGKILL",
          reached: true,
        });
        let before: string | undefined;
        {
          using db = new Database(custody.filename, {
            readwrite: true,
            create: false,
          });
          before = db
            .query<{ data: string }, []>(
              "SELECT data FROM enrolment WHERE id=1",
            )
            .get()?.data;
          expect(Boolean(before)).toBe(phase !== "verified");
          db.run("UPDATE dispatch_ready SET ready=1");
          db.run(
            "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
            [now - 1],
          );
        }
        expect(custody.reconcile(fault === "normal" ? undefined : fault)).toBe(
          "withdrawn",
        );
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(false);
        expect(enrolmentSlot(reopened)).toBe(before);
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual({
          id: 1,
        });
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test(
  "a timeout after insertion still permits diagnosis of the rolled back transaction",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        expect(custody.launch("inserted")).toEqual({
          signal: "SIGKILL",
          reached: true,
        });
        expect(custody.reconcile("timeout")).toBe("withdrawn");
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(false);
        retained(load(reopened), original);
        expect(enrolmentSlot(reopened)).toBeUndefined();
        expect(
          reopened.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(reopened.query("SELECT id FROM quarantine").get()).toBeNull();
        expect(() => reopened.run("DELETE FROM installation")).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each([
  ...childFaults,
  "malformed stored UTF-8",
  "non-text receipt",
  "deleted",
  "edited",
  "unreadable",
  "owner",
  "clock",
  "stopped owner",
  "stopped timeout",
  "stopped output exceeded",
  "stopped clean exit",
  "stopped receipt",
  "frozen deleted",
  "frozen edited",
  "frozen matching",
  "quarantine",
  "unicode",
  "control",
])(
  "the first observation permits ordinary reads only with matching evidence (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, now } = yield* setup(seed);
        if (fault === "unicode" || fault.endsWith("UTF-8")) {
          const policyVersion = "policy-\uFFFD";
          Object.assign(records.registration, { policyVersion });
          Object.assign(records.registration.nomination, { policyVersion });
        }
        using custody = superviseChild(seed, records);
        const stopped = fault.startsWith("stopped") || fault === "quarantine";
        const phase = stopped ? "verified" : "committed";
        const child = custody.launch(phase);
        {
          // Inject a fault in the disposable SQLite file without attaching
          // an admitted installation while the supervisor is blocked.
          using db = new Database(custody.filename, {
            readwrite: true,
            create: false,
          });
          expect(Boolean(db.query("SELECT id FROM enrolment").get())).toBe(
            !stopped,
          );
          if (fault.startsWith("frozen"))
            db.run("UPDATE dispatch_ready SET ready=0");
          if (fault === "malformed stored UTF-8") {
            // Invalid UTF-8 and a literal replacement character decode to
            // the same string with a lossy reader. Only the bytes differ.
            db.run(
              "UPDATE enrolment SET data=replace(data,char(65533),CAST(x'ff' AS TEXT))",
            );
            expect(
              db
                .query(
                  "SELECT typeof(data) AS kind, instr(CAST(data AS BLOB),x'ff')>0 AS changed FROM enrolment",
                )
                .get(),
            ).toEqual({ kind: "text", changed: 1 });
          } else if (fault === "non-text receipt")
            db.run("UPDATE enrolment SET data=CAST(data AS BLOB)");
          else if (fault === "deleted" || fault === "frozen deleted")
            db.run("DELETE FROM enrolment");
          else if (fault === "edited" || fault === "frozen edited")
            db.run(
              "UPDATE enrolment SET data=json_set(data,'$.authenticatedAt',?)",
              [now + 3],
            );
          else if (fault === "unreadable")
            db.run("ALTER TABLE enrolment RENAME TO unavailable");
          else if (fault === "owner" || fault === "stopped owner")
            db.run(
              "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
              [stopped ? now - 1 : now + 1],
            );
          else if (fault === "clock")
            db.run("UPDATE installation SET greatest=?", [now + 4]);
          else if (fault === "quarantine")
            db.run("INSERT INTO quarantine VALUES(1)");
          else if (fault === "stopped receipt")
            db.run("INSERT INTO enrolment VALUES(1, '{}')");
        }
        const accepted = fault === "control" || fault === "unicode";
        expect(
          custody.reconcile(
            childFaults.find(
              (value) => value === fault || "stopped " + value === fault,
            ),
          ),
        ).toBe(accepted ? "committed" : "withdrawn");
        expect(child.signal).toBe("SIGKILL");
        expect(child.reached).toBe(true);
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(accepted);
        const contradiction = [
          "malformed stored UTF-8",
          "non-text receipt",
          "deleted",
          "edited",
          "unreadable",
          "owner",
          "clock",
          "stopped receipt",
          "stopped owner",
          "frozen deleted",
          "frozen edited",
        ].includes(fault);
        expect(reopened.query("SELECT id FROM quarantine").get()).toEqual(
          contradiction || fault === "quarantine" ? { id: 1 } : null,
        );
        if (accepted) retained(readReady(reopened), records.original);
        else expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test(
  "a missing journal during reconciliation still permits read-only diagnosis after restoration",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        expect(custody.launch("committed").reached).toBe(true);
        const file = custody.filename;
        renameSync(file, file + ".held");
        try {
          expect(custody.filename).toBe(file);
          expect(() => custody.reconcile()).toThrow();
        } finally {
          renameSync(file + ".held", file);
        }
        using current = custody.attach();
        expect(current.admitted()).toBe(false);
        expect(() => current.run("DELETE FROM enrolment")).toThrow();
        expect(enrolmentSlot(current)).toBeDefined();
        expect(() => custody.reconcile()).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["inventory", "gap"])(
  "withdrawal survives failed admission removal and a fresh attachment (%s)",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        const child = custody.launch(phase);
        {
          // A directory at the marker path forces non-recursive removal to
          // fail and leaves a visible path for the next attachment.
          const marker = join(dirname(custody.filename), "admitted");
          rmSync(marker);
          mkdirSync(marker);
          expect(() => custody.reconcile()).toThrow();
          expect(child.signal).toBe("SIGKILL");
          expect(child.reached).toBe(true);
          expect(existsSync(marker)).toBe(true);
        }
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(false);
        expect(() => readReady(reopened)).toThrow();
      }).pipe(Effect.scoped),
    ),
  30_000,
);

test.each(["original", "substituted"])(
  "another journal cannot use the commit with matching receipt bytes and %s records",
  (identity) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { records, original } = yield* setup(seed);
        using custody = superviseChild(seed, records);
        interruptEnrolment(custody, "committed");
        using journal = custody.attach();
        const snapshot = readReady(journal);
        const data = enrolmentSlot(journal);
        ok(data);
        using other = fresh();
        const second = yield* setup(other);
        if (identity === "substituted")
          Object.assign(records, { journal: second.records.journal });
        save(other, snapshot);
        other.run("INSERT INTO enrolment VALUES(1,?)", [data]);
        expect(readReady(other)).toEqual(snapshot);
        expect(enrolmentSlot(other)).toBe(data);
        const { receipts } = yield* handoff(other, original);
        const restart = yield* Effect.exit(custody.resume(other, receipts));
        expect(restart._tag).toBe("Failure");
        // The rejected connection belongs to another installation.
        expect(other.admitted()).toBe(true);
        using reopened = other.reopen();
        expect(readReady(reopened)).toEqual(snapshot);
        expect(readReady(journal)).toEqual(snapshot);
        expect(enrolmentSlot(journal)).toBe(data);
      }).pipe(Effect.scoped),
    ),
  30_000,
);

for (const phase of [
  "verified",
  "inventory",
  "guard",
  "inserted",
  "gap",
  "response",
  "committed",
  "changed nomination",
  "deleted receipt",
] as const)
  test(
    "the operator checks signed enrolment after process loss (" + phase + ")",
    () =>
      Effect.runPromise(
        Effect.gen(function* () {
          using seed = fresh();
          const { records, original, now, at } = yield* setup(seed);
          expect(enrolmentSlot(seed)).toBeUndefined();
          using custody = superviseChild(seed, records);
          const checkpoint =
            phase === "changed nomination" || phase === "deleted receipt"
              ? "committed"
              : phase;
          interruptEnrolment(custody, checkpoint);
          const missing = phase === "gap" || phase === "response";
          const committed = checkpoint === "committed" || missing;
          const withdrawn = checkpoint !== "committed";
          {
            using db = custody.attach();
            expect(db.admitted()).toBe(!withdrawn);
            const saved = load(db);
            retained(saved, original);
            expect(saved.control.invitation?.greatestSecond).toBe(
              InvitationWatermark.make(phase === "verified" ? now : now + 5),
            );
            expect(
              db.query("SELECT ready, seeded FROM dispatch_ready").all(),
            ).toEqual([
              { ready: Number(committed || phase === "inventory"), seeded: 1 },
            ]);
            expect(db.query("SELECT id FROM quarantine").all()).toEqual([]);
            const rows = () =>
              db
                .query<{ data: string }, []>("SELECT data FROM enrolment")
                .all();
            const before = rows();
            expect(before).toHaveLength(Number(committed));
            if (withdrawn) {
              expect(() =>
                db.run("UPDATE dispatch_ready SET ready=ready"),
              ).toThrow();
              expect(() => readReady(db)).toThrow();
              const { receipts } = yield* handoff(db, original);
              const restart = yield* Effect.exit(custody.resume(db, receipts));
              expect(restart._tag).toBe("Failure");
              expect(load(db)).toEqual(saved);
              expect(rows()).toEqual(before);
              return;
            }
            const { receipts, visitor } = yield* handoff(db, original);
            const { hostFor, confirm, registration } = yield* custody.resume(
              db,
              receipts,
            );
            const host = hostFor(db);
            const recoverable = phase === "committed";
            if (phase === "deleted receipt") {
              inject(db, "DELETE FROM enrolment");
              ok(before[0]);
              expect(host.recorded).toThrow();
              inject(db, "INSERT INTO enrolment VALUES(1,?)", [before[0].data]);
            } else if (phase === "changed nomination") {
              ok(before[0]);
              const id = "b".repeat(32);
              Object.assign(registration.nomination, { id });
              inject(
                db,
                "UPDATE enrolment SET data=json_set(data,'$.nomination.id',?)",
                [id],
              );
              expect(host.recorded).toThrow();
              expect(records.registration.nomination.id).not.toBe(id);
              inject(db, "UPDATE enrolment SET data=?", [before[0].data]);
            } else
              expect(host.recorded()).toEqual(
                yield* Schema.decodeEffect(EnrolmentReceipt)({
                  action: "EnrolApprover",
                  nomination: records.registration.nomination,
                  authenticatedAt: now + 2,
                  recordedAt: now + 5,
                }),
              );
            let verifications = 0;
            let attempts = 0;
            const retry = enrolApprover(
              {
                ...host,
                beginVerification(...args) {
                  verifications++;
                  return host.beginVerification(...args);
                },
                insertIfCurrent(...args) {
                  attempts++;
                  return host.insertIfCurrent(...args);
                },
              },
              confirm(),
            ).pipe(Effect.provideContext(yield* Layer.build(visitor)), at);
            expect((yield* Effect.flip(retry)).status).toBe(
              recoverable ? 409 : 503,
            );
            expect(verifications).toBe(Number(recoverable));
            expect(attempts).toBe(Number(recoverable));
            expect(rows()).toEqual(before);
            expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
              ready: Number(recoverable),
            });
            expect(load(db)).toEqual(saved);
            if (recoverable) {
              // Restore the original only after a contradictory read.
              const alter = (second: number) =>
                inject(
                  db,
                  "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
                  [second],
                );
              alter(now - 1);
              expect(host.recorded).toThrow();
              alter(now);
            }
          }
          using reopened = custody.attach();
          retained(load(reopened), original);
          expect(
            reopened.query("SELECT ready FROM dispatch_ready").get(),
          ).toEqual({ ready: 0 });
          expect(reopened.query("SELECT id FROM quarantine").all()).toEqual([
            { id: 1 },
          ]);
          const restarted = yield* handoff(reopened, original);
          const restart = yield* Effect.exit(
            custody.resume(reopened, restarted.receipts),
          );
          expect(restart._tag).toBe("Failure");
          expect(reopened.admitted()).toBe(false);
        }).pipe(Effect.scoped),
      ),
    30_000,
  );
