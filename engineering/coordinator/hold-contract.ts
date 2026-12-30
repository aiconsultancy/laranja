import { Schema } from "effect";

import { Principal } from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import {
  GatewayGeneration,
  GatewaySelection,
  GatewayRecoveryHistory,
  IncidentEvidencePin,
} from "../../src/hosts/held-gateway.ts";
export {
  GatewayGeneration,
  GatewaySelection,
  IncidentEvidencePin,
} from "../../src/hosts/held-gateway.ts";
import { Deployment, approval } from "../../src/hosts/platform-receipts.ts";
import { EvidenceId } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Authority } from "./journal.ts";
import { Expiry } from "./permissions.ts";

export const GatewayEvidencePin = EvidenceId.pipe(
  Schema.brand("GatewayEvidencePin"),
);
// The independent operator stages the exact affected deployment and release.
// No caller-supplied incident facts, no recovery execution or release command.
export const Order = Schema.Struct({
  target: Target,
  deployment: Deployment.fields.id,
  approval,
  // Missing recovery evidence can never prevent the emergency stop.
  gatewayEvidence: Schema.optionalKey(GatewayEvidencePin),
  incidentEvidence: Schema.optionalKey(IncidentEvidencePin),
  operator: Principal,
  policyVersion: Authority.fields.policyVersion,
  expires: Expiry,
});
export const HoldRecord = Schema.Struct({
  order: Order,
  actor: Principal,
  authority: Authority,
  recordedAt: Schema.Natural,
});
export const Consent = Schema.Struct({
  action: Schema.Literal("ApproveGatewayRollback"),
  hold: HoldRecord,
  approver: Principal,
});
export const GatewayDecision = Schema.Struct({
  ...Consent.fields,
  authority: Authority,
  recordedAt: Schema.Natural,
});
export const DispatchRequest = Schema.Struct({
  action: Schema.Literal("DispatchGatewayRollback"),
  decision: GatewayDecision,
});
export const GatewayReservation = Schema.Struct({
  retained: GatewaySelection,
  base: GatewaySelection,
  generation: GatewayGeneration,
});
export const DispatchReceipt = Schema.Struct({
  ...DispatchRequest.fields,
  gateway: GatewayReservation,
  authority: Authority,
  recordedAt: Schema.Natural,
  expires: Expiry,
});

export const RecoveryQuery = Schema.Struct({
  action: Schema.Literal("ReadGatewayRecovery"),
  target: Target,
  incidentEvidence: IncidentEvidencePin,
});
export const RecoveryStatus = Schema.Struct({
  target: Target,
  incidentEvidence: IncidentEvidencePin,
  recordedAt: Timestamp,
  gateway: GatewayRecoveryHistory,
  writes: Schema.Literal("held"),
  next: Schema.Literal("independent-review"),
});

export const decisionKey = "recovery:gateway-approval";
export const dispatchKey = "recovery:gateway-dispatch";
export const reconciliationKey = "recovery:gateway-reconciliation";
