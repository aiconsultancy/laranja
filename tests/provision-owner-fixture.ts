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
function current(db: InstallationJournal, original: Snapshot) {
  const snapshot = readReady(db);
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
  ok(greatestSecond >= reservation.openedAt);
  if (record.state === "claimed") ok(greatestSecond >= record.boundAt);
  return { snapshot, invitation };
}

function enter(db: InstallationJournal, original: Snapshot) {
  const { snapshot, invitation } = current(db, original);
  return { snapshot, invitation, ...beginDispatch(db, snapshot) };
}

export const handoff = Effect.fnUntraced(function* (
  db: InstallationJournal,
  original: Snapshot,
) {
  strictEqual(original.control.checkpoint?.through, "complete");
  ok(original.control.invitation);
  const { reservation } = original.control.invitation;
  const reader = yield* InstallationReader.pipe(
    Effect.provide(operator(db).layer),
  );
  let active: ReturnType<typeof enter> | undefined;
  const time = InvitationTime.of({
    exclusive(run) {
      const session = enter(db, original);
      active = session;
      try {
        const result = run((observed) => {
          strictEqual(active, session);
          return session.advance(observed);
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
      const { invitation } = current(db, original);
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
      commit(mutation);
      active = undefined;
      return { completion: Promise.resolve(matches ? "applied" : "conflict") };
    },
  };
  const shared = Layer.merge(
    Layer.succeed(InvitationTime, time),
    Layer.succeed(InstallationReader, reader),
  );
  return {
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
