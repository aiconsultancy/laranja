import type {
  DurableObjectStorage,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { deny } from "./authority.ts";
import { HandoverApproval } from "./handover-approval.ts";

// Restore's last write returns control to the pilot in R2. SQLite keeps each
// attempt before the write and one final record of the attempt that landed.
const confirmedKey = "handover:reopening";
const attemptsKey = "handover:reopening-attempts";

type Approval = typeof HandoverApproval.Type;
type Pointer = typeof State.Type;
interface Pilot {
  readonly text: string;
  readonly etag: string;
  readonly stamp: string | undefined;
}

const conflict = () => deny(409);
const strict = { onExcessProperty: "error" } as const;
const PointerText = Schema.fromJsonString(State);
const encodePointer = Schema.encodeEffect(PointerText);
const decodePointer = Schema.decodeOption(PointerText, strict);
const decodeConfirmed = Schema.decodeUnknownEffect(HandoverApproval, strict);
const decodeAttempts = Schema.decodeUnknownEffect(
  Schema.Array(HandoverApproval),
  strict,
);
const stampOf = ({ digest, approvedAt }: Approval) => digest + ":" + approvedAt;

const readAttempts = (kv: Pick<SyncKvStorage, "get">) =>
  decodeAttempts(kv.get(attemptsKey) ?? []).pipe(Effect.mapError(conflict));

// Import accepts canonical pilot bytes. A trailing newline on restoration also
// fences delayed ETag writes when no promotion occurred.
const reopenedText = (pointer: Pointer) =>
  encodePointer(pointer).pipe(Effect.map((text) => text + "\n"));

// Finds the attempt that reopened the pilot and what the pilot has done since.
// It changes nothing. Matching bytes without a known stamp prove nothing.
export const findReopening = Effect.fnUntraced(function* (
  kv: Pick<SyncKvStorage, "get">,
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
  // A later pilot release drops the stamp. The pilot cannot publish over the
  // fence, so a single attempt must have landed. Two cannot be told apart.
  const approval = unchanged
    ? attempts.find((attempt) => stampOf(attempt) === pilot.stamp)
    : published && attempts.length === 1
      ? attempts[0]
      : undefined;
  return approval && { approval, unchanged, published };
});

// The first confirmed reopening is final. No order can write another.
export const confirmReopening = (
  storage: Pick<DurableObjectStorage, "kv" | "transactionSync">,
  approval: Approval,
) =>
  storage.transactionSync(() => {
    const { kv } = storage;
    if (kv.get(confirmedKey) === undefined) kv.put(confirmedKey, approval);
    kv.delete(attemptsKey);
  });

export const reopenPilot = Effect.fnUntraced(function* (
  storage: Pick<DurableObjectStorage, "kv" | "transactionSync">,
  bucket: R2Bucket,
  fence: Pilot,
  restored: Pointer,
  approval: Approval,
) {
  const { kv } = storage;
  const body = yield* reopenedText(restored);
  const attempts = yield* readAttempts(kv);
  const stamp = stampOf(approval);
  const known = attempts.some((attempt) => stampOf(attempt) === stamp);
  if (!known) kv.put(attemptsKey, [...attempts, approval]);
  const saved = yield* Effect.tryPromise({
    try: () =>
      bucket.put("release", body, {
        onlyIf: { etagMatches: fence.etag },
        customMetadata: { approval: stamp },
      }),
    catch: conflict,
  });
  if (saved) return confirmReopening(storage, approval);
  // R2 refused this write. An earlier one with this approval may have landed.
  if (!known) kv.put(attemptsKey, attempts);
  return yield* Effect.fail(conflict());
});
