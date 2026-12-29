import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  fresh,
  load,
  readReady,
} from "../../tests/provision-installation-fixture.ts";
import {
  assertEnrolmentSlot,
  handoff,
  retained,
} from "../../tests/provision-owner-fixture.ts";
import { setup, superviseChild } from "./approver-enrolment-fixture.ts";
import { EnrolmentReceipt } from "./approver-enrolment.ts";

test.each([
  ["deadline", "intact"],
  ["overflow", "intact"],
  ["overflow", "changed"],
] as const)(
  "a real Bun %s after commit withdraws admission with the owner %s",
  (phase, owner) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using seed = fresh();
        const { original, records, now } = yield* setup(seed);
        const expected = yield* Schema.encodeEffect(
          Schema.fromJsonString(EnrolmentReceipt),
        )(
          yield* Schema.decodeEffect(EnrolmentReceipt)({
            action: "EnrolApprover",
            nomination: records.registration.nomination,
            authenticatedAt: now + 2,
            recordedAt: now + 5,
          }),
        );
        using custody = superviseChild(seed, records);
        const child = custody.launch(phase);
        expect(child.reached).toBe(true);
        expect(child.signal).toBe("SIGTERM");
        expect(child.limit).toEqual({
          timedOut: phase === "deadline",
          exceeded: phase === "overflow",
          retainedBytes: 0,
        });
        expect(() => custody.attach()).toThrow("unresolved child transfer");
        if (owner === "changed") {
          using raw = new Database(custody.filename, {
            readwrite: true,
            create: false,
          });
          raw.run(
            "UPDATE installation SET data=json_set(data,'$.control.invitation.record.boundAt',?)",
            [now - 1],
          );
        }
        // No injected status or replacement frame. A real limit failure
        // invalidates even a complete message from the committed writer.
        expect(custody.reconcile()).toBe("withdrawn");
        {
          using db = custody.attach();
          expect(db.admitted()).toBe(false);
          expect(() => readReady(db)).toThrow();
          expect(() => db.run("UPDATE dispatch_ready SET ready=1")).toThrow();
          assertEnrolmentSlot(db, expected);
          if (owner === "intact") retained(load(db), original);
          expect(db.query("SELECT ready FROM dispatch_ready").get()).toEqual({
            ready: Number(owner === "intact"),
          });
          expect(db.query("SELECT id FROM quarantine").get()).toEqual(
            owner === "changed" ? { id: 1 } : null,
          );
          const { receipts } = yield* handoff(db, original);
          expect((yield* Effect.exit(custody.resume(db, receipts)))._tag).toBe(
            "Failure",
          );
        }
        using reopened = custody.attach();
        expect(reopened.admitted()).toBe(false);
        expect(() => readReady(reopened)).toThrow();
        assertEnrolmentSlot(reopened, expected);
      }).pipe(Effect.scoped),
    ),
  30_000,
);
