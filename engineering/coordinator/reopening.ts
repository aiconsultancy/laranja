import type { DurableObjectStorage, R2Bucket } from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  HandoverApproval,
  ReopeningAttempts as Attempts,
  reopeningAttemptsKey as attemptsKey,
  reopeningKey as confirmedKey,
  hasExecution,
  restoreOrderKey,
  decisionWindow,
  sameDecision,
  type ReadStore,
  type Decision,
} from "./handover-approval.ts";
import { HandoverInstruction } from "./handover.ts";

// Restore's last write returns control to the pilot in R2. SQLite keeps every
// approval that attempted it and the exact fence version they could replace,
// then one final record of the approval that R2 shows reopened the pilot.
export const hasReopening = (kv: ReadStore) =>
  kv.get(restoreOrderKey) !== undefined ||
  kv.get(attemptsKey) !== undefined ||
  kv.get(confirmedKey) !== undefined;

type Approval = typeof HandoverApproval.Type;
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
const decodeConfirmed = Schema.decodeUnknownEffect(HandoverApproval, strict);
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
const sameTarget = Schema.toEquivalence(Target);
const sameInstruction = Schema.toEquivalence(HandoverInstruction);
const sameOrder = Schema.toEquivalence(HandoverApproval.fields.order);
export const reopeningRecord = Effect.fnUntraced(function* (
  kv: ReadStore,
  execution: Approval | undefined,
  sourceVersion: string,
  now: number,
  earliest: number = execution?.approvedAt ?? 0,
) {
  const closing = kv.get(restoreOrderKey);
  if (closing !== undefined && closing !== execution?.digest)
    return yield* Effect.fail(conflict());
  const decisions: Decision[] = [];
  const attempts = yield* readAttempts(kv);
  const saved = kv.get(confirmedKey);
  if (!execution) {
    if (attempts || saved !== undefined) return yield* Effect.fail(conflict());
    return { decisions, record: undefined };
  }
  // A renewed approval can change time, and a backup can have a different
  // order. One digest must always identify the same complete order.
  // Each known renewal ended its predecessor's window, even when both
  // have since been replaced. Keep the earliest feasible use per digest.
  const orders = new Map([
    [execution.digest, { approval: execution, earliest }],
  ]);
  let superseded = false;
  const matches = (approval: Approval) => {
    const window = decisionWindow(kv, approval, now, execution);
    earliest = Math.max(earliest, approval.approvedAt);
    if (!window || earliest > window.through) return false;
    if (!window.exact) superseded = true;
    const { digest, order } = approval;
    const previous = orders.get(digest);
    if (previous) {
      const prior = previous.approval;
      if (
        !sameOrder(prior.order, order) ||
        (approval.approvedAt === prior.approvedAt
          ? !sameDecision(approval, prior)
          : approval.approvedAt < previous.earliest)
      )
        return false;
    } else if (
      hasExecution(kv, digest) ||
      !sameInstruction(order.instruction, execution.order.instruction) ||
      !sameTarget(order.target, execution.order.target)
    )
      return false;
    decisions.push(window);
    orders.set(digest, { approval, earliest });
    return true;
  };
  if (saved !== undefined) {
    const approval = yield* decodeConfirmed(saved).pipe(
      Effect.mapError(conflict),
    );
    if (attempts || !matches(approval)) return yield* Effect.fail(conflict());
    return {
      decisions,
      record: superseded
        ? ({ _tag: "Superseded" } as const)
        : ({ _tag: "Confirmed", stamp: stampOf(approval) } as const),
    };
  }
  if (!attempts) return { decisions, record: { _tag: "NoRecord" } as const };
  const { fence, approvals } = attempts;
  // The staged version still held the pilot pointer. Pause had to replace
  // that object before any Restore attempt could target its fence.
  if (
    !fence ||
    fence === sourceVersion ||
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
) {
  const unchanged = pilot.text === (yield* reopenedText(restored));
  const published = Option.exists(
    decodePointer(pilot.text),
    ({ generation }) => generation > restored.generation,
  );
  const saved = kv.get(confirmedKey);
  if (saved !== undefined) {
    const approval = yield* decodeConfirmed(saved).pipe(
      Effect.mapError(conflict),
    );
    return { approval, unchanged, published };
  }
  const attempts = yield* readAttempts(kv);
  const approval = attempts?.approvals.find(
    (attempt) => stampOf(attempt) === pilot.stamp,
  );
  return approval && unchanged ? { approval, unchanged, published } : undefined;
});

// The first confirmed reopening is final. No order can write another.
export const confirmReopening = (
  storage: Pick<DurableObjectStorage, "kv" | "transactionSync">,
  approval: Approval,
  validNow: () => boolean,
) =>
  storage.transactionSync(() => {
    const { kv } = storage;
    if (kv.get(confirmedKey) !== undefined) return true;
    if (!validNow()) return false;
    kv.put(confirmedKey, approval);
    kv.delete(attemptsKey);
    return true;
  });

export const reopenPilot = Effect.fnUntraced(function* (
  storage: Pick<DurableObjectStorage, "kv" | "transactionSync">,
  bucket: R2Bucket,
  fence: Pilot,
  restored: Pointer,
  { approval, validNow }: { approval: Approval; validNow: () => boolean },
) {
  const { kv } = storage;
  const body = yield* reopenedText(restored);
  const attempts = yield* readAttempts(kv);
  // A new version of the fence means that somebody closed the pilot again after
  // an attempt whose outcome is unknown.
  if (attempts && attempts.fence !== fence.version)
    return yield* Effect.fail(conflict());
  const approvals = attempts?.approvals ?? [];
  const stamp = stampOf(approval);
  if (!validNow()) return yield* Effect.fail(deny());
  if (!approvals.some((attempt) => stampOf(attempt) === stamp))
    kv.put(
      attemptsKey,
      Attempts.make({
        fence: fence.version,
        approvals: [...approvals, approval],
      }),
    );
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
  if (!confirmReopening(storage, approval, validNow))
    return yield* Effect.fail(deny());
});
