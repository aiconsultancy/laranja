import { DateTime, Effect, Option, Result, Schema } from "effect";

import { SwitchReceipt } from "../src/hosts/gateway-update-history.ts";
import { hash } from "../src/hosts/import-site.ts";
import {
  approval as Approval,
  current,
  Deployment,
  matches,
  Update,
} from "../src/hosts/platform-receipts.ts";
import {
  isChallengeStatus,
  isSuccessStatus,
  OwnerAfter,
  ownerFailures,
  OwnerTarget,
  summarise,
  TargetFingerprint,
  targetFingerprint,
  Verdict,
} from "./owner-probe-contract.ts";

const ObservedAt = Schema.String.check(
  Schema.makeFilter((value) =>
    Option.exists(
      DateTime.make(value),
      (timestamp) => DateTime.formatIso(timestamp) === value,
    ),
  ),
);
export const ProbeReport = Schema.Struct({
  advisory: Schema.Literal(true),
  observedAt: ObservedAt,
  ownerAfter: Schema.NullOr(OwnerAfter),
  targetFingerprint: TargetFingerprint,
  outcome: Schema.Literals(["passed", "failed", "unknown"]),
  checks: Schema.Struct({
    publicHttp: Verdict,
    protectedRoute: Verdict,
    servedVersion: Verdict,
    moduleDigest: Verdict,
    ownerSignIn: Schema.Union(
      Verdict.members.map((variant) =>
        variant.mapFields((fields) => ({
          ...fields,
          method: Schema.Literal("manual-browser"),
        })),
      ),
    ),
  }),
}).check(
  Schema.makeFilter(
    ({ outcome, checks }) =>
      outcome === summarise(checks) &&
      (checks.publicHttp.verdict !== "pass" ||
        isSuccessStatus(checks.publicHttp.status)) &&
      (checks.protectedRoute.verdict !== "pass" ||
        isChallengeStatus(checks.protectedRoute.status)),
  ),
);
type ProbeReport = typeof ProbeReport.Type;
type Receipt = typeof SwitchReceipt.Type;
type DeploymentId = Deployment["id"];

const strict = { onExcessProperty: "error" } as const;
const decodeTarget = Schema.decodeUnknownOption(OwnerTarget, strict);
const decodeApproval = Schema.decodeUnknownOption(Approval);
const decodeDeployment = Schema.decodeUnknownOption(Deployment.fields.id);
const decodePlan = Schema.decodeUnknownOption(
  Schema.fromJsonString(Update),
  strict,
);
const decodeReceipt = Schema.decodeUnknownOption(SwitchReceipt, strict);
const decodeProbe = Schema.decodeUnknownOption(ProbeReport, strict);
const decodeCheckpoint = Schema.decodeUnknownOption(OwnerAfter);
const isOwnerFailure = Schema.is(Schema.Literals(ownerFailures));

export interface LockoutIncidentEvidence {
  readonly target: unknown;
  readonly approval: unknown;
  readonly deployment: unknown;
  readonly planBytes?: Uint8Array;
  readonly promotion?: unknown;
  readonly failure?: unknown;
  readonly recovery?: {
    readonly receipt?: unknown;
    readonly ownerAfter?: unknown;
    readonly probe?: unknown;
  };
}

const confirmsVersion = ({ checks }: ProbeReport) =>
  checks.servedVersion.verdict === "pass" &&
  checks.servedVersion.status === 200 &&
  checks.moduleDigest.verdict === "pass" &&
  checks.moduleDigest.status === null;

const confirmsDenial = ({ checks: { ownerSignIn } }: ProbeReport) =>
  ownerSignIn.verdict === "fail" &&
  isOwnerFailure(ownerSignIn.reason) &&
  (ownerSignIn.reason === "gateway-denied"
    ? ownerSignIn.status === 401 || ownerSignIn.status === 403
    : ownerSignIn.status === null);

// A separate verifier may see a different Worker during propagation. Only
// a versioned identity response can tie the owner's sample to a Worker.
function denialScope(probe: ProbeReport) {
  const reason = probe.checks.ownerSignIn.reason;
  return reason === "identity-mismatch" || reason === "gateway-read-denied"
    ? ("worker-version" as const)
    : ("origin" as const);
}

function confirmIncident(
  evidence: LockoutIncidentEvidence,
  deployment: DeploymentId,
) {
  const target = Option.getOrUndefined(decodeTarget(evidence.target));
  if (!target) return Result.fail("target-unavailable" as const);

  const approval = Option.getOrUndefined(decodeApproval(evidence.approval));
  const bytes = evidence.planBytes;
  const plan =
    bytes && approval === hash(bytes)
      ? Option.getOrUndefined(decodePlan(Buffer.from(bytes).toString()))
      : undefined;
  if (
    !approval ||
    plan?.lease.phase !== "ready" ||
    !plan.lease.resources ||
    !matches(plan, plan.manifest.moduleDigest, plan.account)
  )
    return Result.fail("approved-plan-unconfirmed" as const);

  const promotion = Option.getOrUndefined(decodeReceipt(evidence.promotion));
  if (
    promotion?.action !== "promoted" ||
    promotion.approval !== approval ||
    promotion.deployment !== deployment ||
    promotion.deployment === plan.previous.id ||
    promotion.version !== plan.next ||
    promotion.version === current(plan.previous)
  )
    return Result.fail("promotion-unconfirmed" as const);

  const failure = Option.getOrUndefined(decodeProbe(evidence.failure));
  if (!failure) return Result.fail("failure-probe-unavailable" as const);
  if (
    (failure.ownerAfter !== null &&
      Date.parse(failure.observedAt) <= failure.ownerAfter) ||
    failure.targetFingerprint !==
      targetFingerprint({
        ...target,
        version: plan.next,
        digest: plan.manifest.moduleDigest,
      }) ||
    !confirmsDenial(failure) ||
    !confirmsVersion(failure)
  )
    return Result.fail("failure-probe-unconfirmed" as const);

  return Result.succeed({ target, approval, plan, promotion, failure });
}

const unverified = <const Reason extends string>(
  reason: Reason,
  receipt: Receipt | null = null,
) => ({ status: "unknown", reason, receipt }) as const;

function projectRecovery(
  incident: Result.Result.Success<ReturnType<typeof confirmIncident>>,
  evidence: LockoutIncidentEvidence["recovery"],
) {
  const { target, approval, plan, promotion, failure } = incident;
  const receipt = Option.getOrUndefined(decodeReceipt(evidence?.receipt));
  const restored = current(plan.previous);
  // Use the receipt from the trusted updater's provider-history check against
  // the original promotion.
  if (
    receipt?.action !== "rolled-back" ||
    receipt.approval !== approval ||
    receipt.version !== restored ||
    receipt.deployment === promotion.deployment ||
    receipt.deployment === plan.previous.id
  )
    return unverified("rollback-unconfirmed");

  const checkpoint = Option.getOrUndefined(
    decodeCheckpoint(evidence?.ownerAfter),
  );
  if (checkpoint === undefined || checkpoint < Date.parse(failure.observedAt))
    return unverified("recovery-checkpoint-unconfirmed", receipt);
  const probe = Option.getOrUndefined(decodeProbe(evidence?.probe));
  if (!probe) return unverified("recovery-probe-unavailable", receipt);
  if (
    probe.ownerAfter !== checkpoint ||
    Date.parse(probe.observedAt) <= checkpoint ||
    probe.targetFingerprint !==
      targetFingerprint({
        ...target,
        version: restored,
        digest: plan.recoveryDigest,
      })
  )
    return unverified("recovery-probe-unconfirmed", receipt);
  if (confirmsDenial(probe))
    return {
      status: "denied",
      receipt,
      probe,
      denialScope: denialScope(probe),
      versionVerified: confirmsVersion(probe),
    } as const;
  if (
    !confirmsVersion(probe) ||
    probe.outcome !== "passed" ||
    probe.checks.ownerSignIn.status !== null
  )
    return unverified("recovery-probe-unconfirmed", receipt);

  return { status: "verified", receipt, probe } as const;
}

/** Project retained operator evidence without inspecting live state or changing authority. */
export const projectLockoutIncident = (evidence: LockoutIncidentEvidence) =>
  Effect.sync(() => {
    const deployment = Option.getOrUndefined(
      decodeDeployment(evidence.deployment),
    );
    const incident = deployment
      ? confirmIncident(evidence, deployment)
      : Result.fail("deployment-unconfirmed" as const);
    if (Result.isFailure(incident))
      return {
        advisory: true,
        incidentId: deployment ?? null,
        incident: "unknown",
        reason: incident.failure,
        failure: null,
        recovery: unverified("incident-unconfirmed"),
        nextAction: "confirm-incident",
      } as const;

    const recovery = projectRecovery(incident.success, evidence.recovery);
    return {
      advisory: true,
      incidentId: incident.success.promotion.deployment,
      incident: "confirmed",
      denialScope: denialScope(incident.success.failure),
      approval: incident.success.approval,
      failure: incident.success.failure,
      recovery,
      nextAction:
        recovery.status === "verified"
          ? "reconcile-coordinator"
          : recovery.status === "denied"
            ? "investigate-owner-access"
            : "verify-recovery",
    } as const;
  });
