import { Schema } from "effect";

import { Principal } from "../../src/release/index.ts";

export const Epoch = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("TrialWriterEpoch"),
);

// The SHA-256 of the exact CONTROL text. It binds the step, scope, epoch,
// target and every named person.
export const OrderDigest = Schema.String.check(
  Schema.isPattern(/^[0-9a-f]{64}$/u),
).pipe(Schema.brand("HandoverOrderDigest"));

// The coordinator's reply to a recorded approval. The approval relay accepts
// only this shape. It lives apart from the authority checks so that the relay
// bundle carries none of them.
export const ApprovalReceipt = Schema.Struct({
  order: OrderDigest,
  step: Schema.Literals(["Import", "Pause", "Activate", "Restore"]),
  approver: Principal,
  expires: Schema.Int.check(Schema.isGreaterThan(0)),
});
