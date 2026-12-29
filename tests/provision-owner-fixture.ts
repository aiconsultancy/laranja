import { deepStrictEqual, ok, strictEqual } from "node:assert";

import { Effect, Layer, Option, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import {
  firstOwnerKey,
  InstallableOwnerRecord,
  InvitationOperator,
  InvitationTime,
  OwnerControl,
} from "../src/hosts/first-owner.ts";
import { InstallationReader } from "../src/hosts/installation.ts";
import {
  beginDispatch,
  operator,
  readReady,
} from "./provision-installation-fixture.ts";
import type { InstallationJournal } from "./provision-journal.ts";
import { authorize } from "./site-fixture.ts";

type Snapshot = ReturnType<typeof readReady>;
const codec = Schema.fromJsonString(InstallableOwnerRecord);
const encode = Schema.encodeOption(codec);
const decode = Schema.decodeOption(codec, { onExcessProperty: "error" });

// Keep the original installer receipt independent of the mutable owner record.
// Only the decision and the watermark can change after handoff.
function retained(snapshot: Snapshot, original: Snapshot) {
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

export const handoff = Effect.fnUntraced(function* (
  db: InstallationJournal,
  original: Snapshot,
) {
  strictEqual(original.control.checkpoint?.through, "complete");
  ok(original.control.invitation);
  const { reservation } = original.control.invitation;
  const validateRead = (snapshot: Snapshot) => retained(snapshot, original);
  const installer = operator(db, { validateRead });
  const read = () => {
    const snapshot = readReady(db, validateRead);
    const { invitation } = snapshot.control;
    ok(invitation);
    return { snapshot, invitation };
  };
  const enter = () => {
    const { snapshot, invitation } = read();
    return { snapshot, invitation, ...beginDispatch(db, snapshot) };
  };
  const reader = yield* InstallationReader.pipe(
    Effect.provide(installer.layer),
  );
  let active: ReturnType<typeof enter> | undefined;
  const time = InvitationTime.of({
    exclusive(run) {
      const session = enter();
      active = session;
      try {
        const result = run((observed) => {
          strictEqual(active, session);
          active = undefined;
          const greatest = session.advance(observed);
          active = session;
          return greatest;
        });
        // Time-only checks and a refused guard still preserve advances.
        if (active) session.commit();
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
