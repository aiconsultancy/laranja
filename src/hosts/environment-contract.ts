import { type Effect, Schema } from "effect";

import { CandidateId } from "../preview-plan/index.ts";
import {
  EvidenceId,
  Generation,
  Principal,
  Receipt,
  type State,
} from "../release/index.ts";
import { Timestamp } from "./diagnostic-time.ts";
import {
  ProductionEnvironment as scope,
  ServiceId,
} from "./environment-scope.ts";
import { GatewayRecoveryHistory, IncidentEvidencePin } from "./held-gateway.ts";
import { PlatformRelease } from "./platform-evidence.ts";
export const releaseServingByHeader = "X-Laranja-Release-Serving-By";
export const ReleaseServingTime = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("ReleaseServingTime"));
export interface ProductionRelease {
  readonly state: typeof State.Type;
  readonly servingBy?: typeof ReleaseServingTime.Type;
}

const slug = "[a-z][a-z0-9-]{0,62}";
const operation = Schema.String.check(
  Schema.isPattern(new RegExp(`^${slug}$`)),
).pipe(Schema.brand("EnvironmentOperation"));
const planId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("EnvironmentPlanId"),
);
export const EnvironmentQuery = Schema.Record(Schema.String, Schema.Never);
export const EnvironmentInput = Schema.Struct({
  action: Schema.Literals([
    "Request",
    "Approve",
    "Start",
    "Deliver",
    "Cancel",
    "Observe",
    "Rollback",
  ]),
  operation,
  generation: Generation,
  planId,
  recovery: Schema.optionalKey(
    Schema.Struct({
      artifact: Receipt.fields.artifactDigest,
      evidence: EvidenceId,
    }),
  ),
});
const history = Schema.Struct({
  operation,
  result: Schema.Literals([
    "reserved",
    "approved",
    "executing",
    "verified",
    "failed",
    "cancelled",
  ]),
  actor: Principal,
  delegator: Schema.optionalKey(Principal),
  generation: Generation,
});
const digest = Schema.NullOr(Receipt.fields.artifactDigest);
export const EnvironmentView = Schema.Struct({
  scope,
  platform: Schema.optionalKey(PlatformRelease),
  direct: Schema.optionalKey(
    Schema.Struct({
      tests: Schema.Literal("Not run"),
      serviceId: ServiceId,
      planId,
    }),
  ),
  generation: Generation,
  current: digest,
  previous: digest,
  changeId: Schema.NullOr(Receipt.fields.changeId),
  candidate: Schema.NullOr(CandidateId),
  evidence: Schema.NullOr(EvidenceId),
  phase: Schema.Literals([
    "idle",
    "reserved",
    "approved",
    "executing",
    "recovering",
  ]),
  observedAt: Schema.optionalKey(
    Schema.Natural.pipe(Schema.brand("EnvironmentObservationTime")),
  ),
  health: Schema.Literals(["healthy", "unhealthy", "unknown"]),
  blockers: Schema.Array(Schema.String),
  actions: Schema.Array(EnvironmentInput),
  history: Schema.Array(history),
});
// A held gateway is a read-only reconciliation, never an offer or a
// statement about the health of the application being held.
export const HeldGateway = Schema.Struct({
  scope,
  operation,
  generation: Generation.check(Schema.isGreaterThan(0)),
  current: Receipt.fields.artifactDigest,
  evidence: EvidenceId,
  planId,
  incidentEvidence: IncidentEvidencePin,
  recordedAt: Timestamp,
  gateway: GatewayRecoveryHistory,
  writes: Schema.Literal("held"),
  next: Schema.Literal("independent-review"),
  actions: Schema.Tuple([]),
});
export const EnvironmentRead = Schema.Union([EnvironmentView, HeldGateway]);
// This local capability cannot be selected by an HTTP client or a
// string-valued Worker binding.
export const recoveryReader = Symbol("operator recovery");
export const recoveryRefusal =
  "Stop and reconcile independently. Keep writes held.";
export interface EnvironmentSession {
  readonly recovery?: true;
  readonly closeRecovery?: () => void;
  readonly get: (
    query: typeof EnvironmentQuery.Type,
  ) => Effect.Effect<typeof EnvironmentRead.Type, Response>;
  readonly act: (
    input: typeof EnvironmentInput.Type,
  ) => Effect.Effect<typeof EnvironmentView.Type, Response>;
}
