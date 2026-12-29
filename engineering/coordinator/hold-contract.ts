import { Schema } from "effect";

import { Principal } from "../../src/hosts/access.ts";
import { Deployment, approval } from "../../src/hosts/platform-receipts.ts";
import { Target } from "./delivery.ts";
import { Authority } from "./journal.ts";
import { Expiry } from "./permissions.ts";

// The independent operator stages the exact affected deployment and release.
// No caller-supplied incident facts, no recovery execution or release command.
export const Order = Schema.Struct({
  target: Target,
  deployment: Deployment.fields.id,
  approval,
  operator: Principal,
  policyVersion: Authority.fields.policyVersion,
  expires: Expiry,
});
export const Record = Schema.Struct({
  order: Order,
  actor: Principal,
  authority: Authority,
  recordedAt: Schema.Natural,
});
export const Consent = Schema.Struct({
  action: Schema.Literal("ApproveGatewayRollback"),
  hold: Record,
  approver: Principal,
});
export const GatewayDecision = Schema.Struct({
  ...Consent.fields,
  authority: Authority,
  recordedAt: Schema.Natural,
});
