import { Effect, Option, Schema, Stream } from "effect";

import { Principal } from "../../src/release/index.ts";

export const Epoch = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("TrialWriterEpoch"),
);

// The SHA-256 of the exact CONTROL bytes. It binds the step, scope, epoch,
// target and every named identity.
export const OrderDigest = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/u),
).pipe(Schema.brand("HandoverOrderDigest"));

// An earlier relay returned a bare boolean for a source comparison.
// Version 2 distinguishes that evidence from an exact signed staging.
export const ImportStatus = Schema.Struct({
  version: Schema.Literal(2),
  order: OrderDigest,
  orderType: Schema.Literals(["signed", "legacy"]),
  staged: Schema.Boolean,
});

// The coordinator's reply to a recorded approval. The approval relay accepts
// only this shape. It lives apart from the authority checks so that the relay
// bundle carries none of them.
export const ApprovalReceipt = Schema.Struct({
  order: OrderDigest,
  step: Schema.Literals(["Import", "Pause", "Activate", "Restore"]),
  approver: Principal,
  expires: Schema.Int.check(Schema.isGreaterThan(0)),
});

// Workerd may expose an empty POST as a stream with no length header.
// Only wait for the first nonempty chunk while holding the private gate.
export const emptyInspection = Effect.fnUntraced(function* ({ body }: Request) {
  if (body === null) return true;
  return yield* Stream.fromReadableStream({
    evaluate: () => body,
    onError: () => false,
  }).pipe(
    Stream.filter((chunk) => chunk.byteLength > 0),
    Stream.runHead,
    Effect.map(Option.isNone),
    Effect.timeout("1 second"),
    Effect.orElseSucceed(() => false),
  );
});
