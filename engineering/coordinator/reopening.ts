import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { deny } from "./authority.ts";
import {
  type HandoverApproval,
  ReopeningAttempts as Attempts,
  reopeningAttemptsKey as attemptsKey,
  reopeningKey as confirmedKey,
  type Confirmation,
  retainedReopenings,
  sameDecision,
  attemptOrder,
  decisionWindow,
  type ReadStore,
  type Decision,
} from "./handover-approval.ts";
import { LegacyConfirmation, readConfirmation } from "./handover-records.ts";
import { readClose, recordClose, restoreOrderKey } from "./restore-close.ts";

// Restore's last write returns control to the pilot in R2. SQLite keeps every
// approval that attempted it and the exact fence version they could replace,
// then one final record of the approval that R2 shows reopened the pilot.
export const hasReopening = (kv: ReadStore) =>
  kv.get(restoreOrderKey) !== undefined ||
  kv.get(attemptsKey) !== undefined ||
  kv.get(confirmedKey) !== undefined;

type Approval = typeof HandoverApproval.Type;
interface ReopeningStorage {
  readonly transactionSync: DurableObjectStorage["transactionSync"];
  readonly kv: ReadStore & Pick<DurableObjectStorage["kv"], "put" | "delete">;
}
type Pointer = typeof State.Type;
interface Pilot {
  readonly text: string;
  readonly etag: string;
  readonly version: string;
  readonly stamp: string | undefined;
}

const conflict = () => deny(409);
const strict = { onExcessProperty: "error" } as const;
const PointerText = Schema.fromJsonString(State);
const encodePointer = Schema.encodeEffect(PointerText);
const decodePointer = Schema.decodeOption(PointerText, strict);
const confirmedWinner = (record: typeof Confirmation.Type) =>
  "winner" in record ? record.winner : record;
const decodeAttempts = Schema.decodeUnknownEffect(Attempts, strict);
const stampOf = ({ digest, approvedAt }: Approval) => digest + ":" + approvedAt;

const readAttempts = Effect.fnUntraced(function* (kv: ReadStore) {
  const saved = kv.get(attemptsKey);
  return saved === undefined
    ? undefined
    : yield* decodeAttempts(saved).pipe(Effect.mapError(conflict));
});

// Project only the evidence needed to compare with R2. Never try to confirm
// a write here, even if a stamp is visible on the live object.
export const reopeningRecord = Effect.fnUntraced(function* (
  kv: ReadStore,
  execution: Approval | undefined,
  sourceVersion: string,
  now: number,
  earliest: number = execution?.approvedAt ?? 0,
) {
  const close = readClose(kv);
  if (
    close === null ||
    (close &&
      (close.digest !== execution?.digest || close.fence === sourceVersion))
  )
    return yield* Effect.fail(conflict());
  const decisions: Decision[] = [];
  const attempts = yield* readAttempts(kv);
  const saved = kv.get(confirmedKey);
  if (!execution) {
    if (attempts || saved !== undefined) return yield* Effect.fail(conflict());
    return { decisions, record: undefined };
  }
  const ordered = attemptOrder(kv, execution, earliest);
  let superseded = false;
  const matches = (approval: Approval) => {
    const window = decisionWindow(kv, approval, now, execution);
    if (!window || !ordered(approval, window.through)) return false;
    if (!window.exact) superseded = true;
    decisions.push(window);
    return true;
  };
  if (saved !== undefined) {
    const confirmed = readConfirmation(saved, close);
    if (!confirmed) return yield* Effect.fail(conflict());
    const records = retainedReopenings(kv);
    if (
      !records ||
      new Set(records.map(stampOf)).size !== records.length ||
      !records.every(matches)
    )
      return yield* Effect.fail(conflict());
    return {
      decisions,
      record: superseded
        ? ({ _tag: "Superseded" } as const)
        : ({
            _tag: "Confirmed",
            stamp: stampOf(confirmedWinner(confirmed)),
          } as const),
    };
  }
  if (!attempts) return { decisions, record: { _tag: "NoRecord" } as const };
  const { fence, approvals } = attempts;
  // The staged version still held the pilot pointer. Pause had to replace
  // that object before any Restore attempt could target its fence.
  if (
    !fence ||
    fence === sourceVersion ||
    (close?.fence && fence !== close.fence) ||
    !approvals.length ||
    !approvals.every(matches)
  )
    return yield* Effect.fail(conflict());
  const stamps = approvals.map(stampOf);
  if (new Set(stamps).size !== stamps.length)
    return yield* Effect.fail(conflict());
  return {
    decisions,
    record: superseded
      ? ({ _tag: "Superseded" } as const)
      : ({ _tag: "Unconfirmed", fence, stamps } as const),
  };
});

// Import accepts canonical pilot bytes. A trailing newline on restoration also
// fences delayed ETag writes when no promotion occurred.
const reopenedText = (pointer: Pointer) =>
  encodePointer(pointer).pipe(Effect.map((text) => text + "\n"));

// Finds the approval that reopened the pilot and what the pilot has done since.
// It changes nothing. Until a reopening is confirmed, only R2's stamp proves it.
// Matching bytes or a later release without that stamp prove nothing.
export const findReopening = Effect.fnUntraced(function* (
  kv: ReadStore,
  pilot: Pilot,
  restored: Pointer,
  marker: string,
) {
  const close = readClose(kv);
  if (close === null) return yield* Effect.fail(conflict());
  const unchanged = pilot.text === (yield* reopenedText(restored));
  if (pilot.stamp !== undefined && !unchanged)
    return yield* Effect.fail(conflict());
  const published = Option.exists(
    decodePointer(pilot.text),
    ({ generation }) => generation > restored.generation,
  );
  const saved = kv.get(confirmedKey);
  if (saved !== undefined) {
    const confirmed = readConfirmation(saved, close);
    if (!confirmed) return yield* Effect.fail(conflict());
    const approval = confirmedWinner(confirmed);
    if (
      close?.fence === pilot.version ||
      ("winner" in confirmed && confirmed.history.fence === pilot.version)
    )
      return yield* Effect.fail(conflict());
    if (pilot.stamp !== undefined && pilot.stamp !== stampOf(approval))
      return yield* Effect.fail(conflict());
    return { approval, unchanged, published };
  }
  const attempts = yield* readAttempts(kv);
  if (!attempts) {
    if (
      pilot.text !== marker ||
      (close?.fence && close.fence !== pilot.version)
    )
      return yield* Effect.fail(conflict());
    return;
  }
  // The original marker, exact reopened bytes or a later pilot generation
  // are the only readable outcomes. Only an exact stamp can name a winner.
  const paused = pilot.text === marker;
  if (
    (close?.fence && attempts.fence !== close.fence) ||
    paused !== (attempts.fence === pilot.version) ||
    (!paused && !unchanged && !published)
  )
    return yield* Effect.fail(conflict());
  if (pilot.stamp === undefined) return;
  const approval = attempts.approvals.find(
    (attempt) => stampOf(attempt) === pilot.stamp,
  );
  if (!approval) return yield* Effect.fail(conflict());
  return { approval, unchanged, published };
});

function confirmation(
  winner: Approval,
  history: typeof Attempts.Type,
  index: number,
  legacy: boolean,
) {
  if (!legacy) return { winner, history };
  return history.approvals.length === 1
    ? winner
    : LegacyConfirmation.make([history.fence, index, history.approvals]);
}

// The first confirmed reopening is final. No order can write another.
export const confirmReopening = (
  storage: ReopeningStorage,
  approval: Approval,
  validNow: () => boolean,
) =>
  Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const { kv } = storage;
        if (kv.get(confirmedKey) !== undefined) return validNow();
        const records = retainedReopenings(kv);
        const index = records?.findIndex((row) => sameDecision(row, approval));
        const history = kv.get(attemptsKey);
        if (index === undefined || index < 0 || !Schema.is(Attempts)(history))
          return false;
        const close = readClose(kv);
        if (close === null) return false;
        const saved = confirmation(approval, history, index, !close?.fence);
        if (!validNow()) return false;
        kv.put(confirmedKey, saved);
        if (close?.fence)
          recordClose(kv, close.digest, close.fence, history.approvals.length);
        kv.delete(attemptsKey);
        return true;
      }),
    catch: () => deny(503),
  });

export const reopenPilot = Effect.fnUntraced(function* (
  storage: ReopeningStorage,
  bucket: {
    put(
      key: string,
      value: string,
      options: {
        onlyIf: { etagMatches: string };
        customMetadata: { approval: string };
      },
    ): Promise<unknown>;
  },
  fence: Pilot,
  restored: Pointer,
  { approval, validNow }: { approval: Approval; validNow: () => boolean },
) {
  const { kv } = storage;
  const body = yield* reopenedText(restored);
  const attempts = yield* readAttempts(kv);
  // A new version of the fence means that somebody closed the pilot again after
  // an attempt whose outcome is unknown.
  const close = readClose(kv);
  if (
    close === null ||
    (close?.fence && close.fence !== fence.version) ||
    (attempts && attempts.fence !== fence.version)
  )
    return yield* Effect.fail(conflict());
  const approvals = attempts?.approvals ?? [];
  const stamp = stampOf(approval);
  const history = Attempts.make({
    fence: fence.version,
    approvals: approvals.some((attempt) => stampOf(attempt) === stamp)
      ? approvals
      : [...approvals, approval],
  });
  // An older write can still win. Let SQLite check every possible final
  // value, including its extra winner, before risking an open pilot. No
  // confirmation becomes visible until the R2 write is actually witnessed.
  yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        if (kv.get(confirmedKey) !== undefined) throw conflict();
        for (const [index, winner] of history.approvals.entries())
          kv.put(
            confirmedKey,
            confirmation(
              structuredClone(winner),
              history,
              index,
              !close?.fence,
            ),
          );
        kv.delete(confirmedKey);
        if (!validNow()) throw deny();
        kv.put(attemptsKey, history);
      }),
    catch: (error) => (error instanceof Response ? error : conflict()),
  });
  if (!validNow()) return yield* Effect.fail(deny());
  const saved = yield* Effect.tryPromise({
    try: () =>
      bucket.put("release", body, {
        onlyIf: { etagMatches: fence.etag },
        customMetadata: { approval: stamp },
      }),
    catch: conflict,
  });
  // An earlier attempt may have won. Repeating the order reads its stamp.
  if (!saved) return yield* Effect.fail(conflict());
  if (!(yield* confirmReopening(storage, approval, validNow)))
    return yield* Effect.fail(deny());
});
