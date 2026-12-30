import { Option, Schema } from "effect";

import { Principal } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { OrderDigest } from "./handover-order.ts";
import { HandoverInstruction } from "./handover.ts";
import { Authority } from "./journal.ts";

export const ApprovedOrder = Schema.Struct({
  operator: Principal,
  instruction: HandoverInstruction,
  target: Target,
  approval: Schema.Struct({ requester: Principal, approver: Principal }),
});
// An order issued before approvals existed can still be decoded, so its Import
// can be inspected. No stored approval can match it, so it can never execute.
export const Order = Schema.Struct({
  ...ApprovedOrder.fields,
  approval: Schema.optionalKey(ApprovedOrder.fields.approval),
});
export const HandoverApproval = Schema.Struct({
  digest: OrderDigest,
  order: ApprovedOrder,
  authority: Authority,
  approvedAt: Schema.Natural,
});

// A backup Restore can attempt or complete the R2 write without being
// the order that closed the SQLite gate. Its approval survives here too.
export const reopeningKey = "handover:reopening";
export const reopeningAttemptsKey = "handover:reopening-attempts";
export const ReopeningAttempts = Schema.Struct({
  fence: Schema.String,
  approvals: Schema.Array(HandoverApproval),
});

// Single attempts and legacy confirmations store just the winner. New
// competing attempts and the winner must survive or fail as one record.
export const Confirmation = Schema.Union([
  HandoverApproval,
  Schema.Struct({ winner: HandoverApproval, history: ReopeningAttempts }),
]);

// A legacy writer could reopen R2 with a history already at the value
// limit. Keep the whole ordered list and identify its winner by position.
// The tuple replaces the two object field names without copying a decision.
export const LegacyConfirmation = Schema.Tuple([
  Schema.NonEmptyString,
  Schema.Natural,
  ReopeningAttempts.fields.approvals,
]);
export const StoredConfirmation = Schema.Union([
  Confirmation,
  LegacyConfirmation,
]);
const decodeConfirmation = Schema.decodeUnknownOption(StoredConfirmation, {
  onExcessProperty: "error",
});

export function readConfirmation(
  value: unknown,
  legacy: boolean,
): typeof Confirmation.Type | undefined {
  const saved = Option.getOrUndefined(decodeConfirmation(value));
  if (!saved || "winner" in saved || "digest" in saved) return saved;
  const [fence, index, approvals] = saved;
  const winner = approvals[index];
  if (!legacy || !winner || approvals.length < 2) return;
  return { winner, history: { fence, approvals } };
}
