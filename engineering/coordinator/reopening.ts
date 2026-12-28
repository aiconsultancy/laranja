import type {
  DurableObjectStorage,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { deny } from "./authority.ts";
import { HandoverApproval } from "./handover-approval.ts";

// Restore's last write returns control to the pilot in R2. SQLite keeps every
// approval that attempted it and the exact fence version they could replace,
// then one final record of the approval that R2 shows reopened the pilot.
const confirmedKey = "handover:reopening";
const attemptsKey = "handover:reopening-attempts";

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
const Attempts = Schema.Struct({
  fence: Schema.String,
  approvals: Schema.Array(HandoverApproval),
});
const decodeAttempts = Schema.decodeUnknownEffect(Attempts, strict);
const stampOf = ({ digest, approvedAt }: Approval) => digest + ":" + approvedAt;

const readAttempts = Effect.fnUntraced(function* (
  kv: Pick<SyncKvStorage, "get">,
) {
  const saved = kv.get(attemptsKey);
  return saved === undefined
    ? undefined
    : yield* decodeAttempts(saved).pipe(Effect.mapError(conflict));
});

// Import accepts canonical pilot bytes. A trailing newline on restoration also
// fences delayed ETag writes when no promotion occurred.
const reopenedText = (pointer: Pointer) =>
  encodePointer(pointer).pipe(Effect.map((text) => text + "\n"));

// Finds the approval that reopened the pilot and what the pilot has done since.
// It changes nothing. Until a reopening is confirmed, only R2's stamp proves it.
// Matching bytes or a later release without that stamp prove nothing.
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
  const approval = attempts?.approvals.find(
    (attempt) => stampOf(attempt) === pilot.stamp,
  );
  return approval && unchanged ? { approval, unchanged, published } : undefined;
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
  // A new version of the fence means that somebody closed the pilot again after
  // an attempt whose outcome is unknown.
  if (attempts && attempts.fence !== fence.version)
    return yield* Effect.fail(conflict());
  const approvals = attempts?.approvals ?? [];
  const stamp = stampOf(approval);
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
  confirmReopening(storage, approval);
});
