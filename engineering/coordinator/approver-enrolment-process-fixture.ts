import { ok, strictEqual } from "node:assert";
import { readFileSync, realpathSync, writeFileSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename } from "node:path";

import { Clock, Effect, Layer, Option, Schema } from "effect";

import { InstallationReader } from "../../src/hosts/installation.ts";
import { atClaimDispatch } from "../../tests/first-owner-fixture.ts";
import { load } from "../../tests/provision-installation-fixture.ts";
import { InstallationJournal } from "../../tests/provision-journal.ts";
import {
  assertEnrolmentSlot,
  handoff,
} from "../../tests/provision-owner-fixture.ts";
import {
  CommitFrame,
  EnrolmentRecords,
  beginEnrolment,
  journalIdentity,
} from "./approver-enrolment-fixture.ts";
import { enrolApprover, EnrolmentReceipt } from "./approver-enrolment.ts";

const Phase = Schema.Literals([
  "verified",
  "inventory",
  "guard",
  "inserted",
  "gap",
  "response",
  "committed",
  "deadline",
  "overflow",
]);

function interrupt(phase: typeof Phase.Type): never {
  writeSync(2, phase);
  if (phase === "deadline" || phase === "overflow") {
    // The full commit frame is already on stdout. Block without polling
    // or self-signalling so only the supervisor can enforce either limit.
    if (phase === "overflow") writeFileSync(1, Buffer.alloc(64 * 1024 + 1));
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 20_000);
    process.exit(1);
  }
  process.kill(process.pid, "SIGKILL");
  // Never unwind into the cleanup paths this drill is interrupting.
  process.exit(1);
}

if (import.meta.main) {
  strictEqual(realpathSync(tmpdir()), process.cwd());
  strictEqual(basename(process.cwd()), "retained");
  await Effect.runPromise(
    Effect.gen(function* () {
      const phase = yield* Schema.decodeUnknownEffect(Phase)(process.argv[2]);
      const records = yield* Schema.decodeEffect(
        Schema.fromJsonString(EnrolmentRecords),
      )(readFileSync(0, "utf8"), { onExcessProperty: "error" });
      using db = InstallationJournal.forLauncher(process.argv[3]);
      const { visitor, receipts, reader } = yield* handoff(
        db,
        records.original,
      );
      const { hostFor, confirm } = yield* beginEnrolment(db, records, receipts);
      const host = hostFor(db, undefined, {
        ...receipts,
        commit(journal, data) {
          const inserted = receipts.commit(journal, data);
          if (!inserted) return false;
          strictEqual(db.inTransaction, false);
          if (phase === "gap") return interrupt("gap");
          if (phase === "response") {
            // Send a visitor-shaped response on the supervisor descriptor.
            writeSync(1, data);
            return interrupt("response");
          }
          // Only the trusted writer uses this one-way supervisor pipe.
          // Preserve exactly what the journal accepted, before returning.
          const wire = Option.getOrThrow(
            Schema.encodeOption(CommitFrame)({
              journal: journalIdentity(db),
              data,
            }),
          );
          strictEqual(writeSync(1, wire), Buffer.byteLength(wire));
          return true;
        },
      });
      const { nomination, rules } = records.registration;
      const now = nomination.owner.boundAt;
      const grant = rules.expiries.find(
        ({ principal }) => principal === nomination.nominee,
      );
      ok(grant);
      const expires = grant.expires / 1000;
      const clock = yield* Clock.Clock;
      const afterRead = Effect.sync(() => {
        if (phase === "inventory") {
          strictEqual(db.inTransaction, false);
          interrupt("inventory");
        }
      });
      yield* enrolApprover(
        {
          ...host,
          beginVerification(...args) {
            const session = host.beginVerification(...args);
            if (phase !== "verified") return session;
            return {
              ...session,
              advance(second) {
                // Both signed samples were verified. Stop before the
                // operator can persist even the first observation.
                strictEqual(second, expires);
                strictEqual(db.inTransaction, false);
                return interrupt("verified");
              },
            };
          },
          prepareReceipt(receipt, guard, confirmInsert) {
            // Observe the journal's own checks. The writer never receives
            // either callback or controls the SQLite transaction.
            if (phase === "guard")
              return host.prepareReceipt(
                receipt,
                () => {
                  strictEqual(guard(), false);
                  strictEqual(db.inTransaction, true);
                  strictEqual(
                    load(db).control.invitation?.greatestSecond,
                    expires,
                  );
                  return interrupt("guard");
                },
                confirmInsert,
              );
            if (phase === "inserted") {
              const expected = Option.getOrThrow(
                Schema.encodeOption(Schema.fromJsonString(EnrolmentReceipt))(
                  receipt,
                ),
              );
              return host.prepareReceipt(receipt, guard, () => {
                confirmInsert();
                strictEqual(db.inTransaction, true);
                assertEnrolmentSlot(db, expected);
                ok(
                  db.query("SELECT id FROM dispatch_ready WHERE ready=0").get(),
                );
                return interrupt("inserted");
              });
            }
            host.prepareReceipt(receipt, guard, confirmInsert);
          },
          insertIfCurrent(receipt) {
            strictEqual(host.insertIfCurrent(receipt), true);
            strictEqual(db.inTransaction, false);
            ok(
              phase === "committed" ||
                phase === "deadline" ||
                phase === "overflow",
            );
            return interrupt(phase);
          },
        },
        confirm(),
      ).pipe(
        Effect.provideService(
          InstallationReader,
          InstallationReader.of({
            ...reader,
            read: (input) =>
              reader.read(input).pipe(Effect.tap(() => afterRead)),
          }),
        ),
        Effect.provideContext(yield* Layer.build(visitor)),
        atClaimDispatch(clock, phase === "verified" ? expires : now + 5, () =>
          phase === "guard" && db.inTransaction ? expires : now + 5,
        ),
      );
    }).pipe(Effect.scoped),
  );
}
