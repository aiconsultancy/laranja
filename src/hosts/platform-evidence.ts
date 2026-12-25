import { type DateTime, Effect, Schema } from "effect";

import { Evidence, EvidenceId, Receipt } from "../release/index.ts";
import { ProductionEnvironment } from "./environment-scope.ts";
import { Version } from "./gateway-version.ts";
import { hash } from "./import-site.ts";
import {
  approval,
  current,
  Deployment,
  matches,
  observedSwitch,
  SelfManifest,
  Update,
} from "./platform-receipts.ts";
import { evidenceCodec } from "./release-evidence.ts";
import { Origin } from "./release-origin.ts";
import { CliDigest, RunnerCommand, RunnerStatus, UpdateId } from "./runner.ts";

export const PlatformTarget = Schema.Struct({
  scope: ProductionEnvironment,
  evidence: EvidenceId,
  changeId: Receipt.fields.changeId,
  candidateHead: Evidence.fields.candidateHead,
  generation: Evidence.fields.generation,
});
const { account, worker, name } = Update.fields;
export const PlatformInstallation = Schema.Struct({
  account,
  worker,
  origin: Origin,
});
const observedAt = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("PlatformObservedAt"),
);
const releaseId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("PlatformReleaseId"),
);
const deployment = Deployment.fields.id;
const Promotion = Schema.Struct({
  action: Schema.Literal("promoted"),
  approval,
  deployment,
  version: Version,
});
const Status = Schema.Struct({
  worker,
  name,
  active: Deployment,
  parent: Deployment,
  message: Schema.NonEmptyString,
});
const Observation = Schema.Struct({
  origin: Origin,
  observation: Schema.Literal("gateway-version"),
  version: Version,
  consecutiveMatches: Schema.Literal(5),
  minimumObservationMillis: Schema.Literal(5000),
});
const offer = RunnerCommand.members[0];
const pair = {
  plan: Schema.NonEmptyString.check(Schema.isMaxLength(16_384)),
  manifest: Schema.NonEmptyString.check(Schema.isMaxLength(2048)),
};
const observed = {
  ...pair,
  origin: Origin,
  promotion: Promotion,
  status: Status,
  offer,
  observedAt,
};
// These records come from independent private sources. The public caller
// identifies an operation and cannot nominate a plan or supply a report.
export const GatewayPreflight = Schema.Struct({
  kind: Schema.Literal("gateway"),
  approval,
  origin: Origin,
  scope: ProductionEnvironment,
});
export const PlatformApproval = Schema.Struct({
  target: PlatformTarget,
  installation: PlatformInstallation,
  approval,
});
export const PlatformActivation = Schema.Union([
  Schema.Struct({
    kind: Schema.Literal("gateway"),
    ...pair,
    live: Deployment,
    observedAt,
  }),
  Schema.Struct({
    kind: Schema.Literal("runner"),
    ...observed,
    observation: Observation,
  }),
]);
export const PlatformEvidence = Schema.Struct({
  target: PlatformTarget,
  ...observed,
  observation: Schema.NullOr(Observation),
  report: RunnerStatus,
});

export const PlatformRelease = Schema.Struct({
  target: PlatformTarget,
  releaseId,
  approval,
  fingerprint: SelfManifest.fields.fingerprint,
  gateway: Schema.Struct({
    phase: Schema.Literals(["observed", "unknown"]),
    version: Version,
    deployment,
    digest: SelfManifest.fields.moduleDigest,
  }),
  runner: Schema.Union([
    Schema.Struct({
      id: UpdateId,
      phase: Schema.Literals(["activated", "restored"]),
      digest: CliDigest,
    }),
    Schema.Struct({
      id: UpdateId,
      phase: Schema.Literals(["failed", "unknown"]),
      digest: Schema.Null,
    }),
  ]),
  observedAt,
});
export class PlatformEvidenceError extends Schema.TaggedError<PlatformEvidenceError>()(
  "PlatformEvidenceError",
  { reason: Schema.Literals(["invalid", "stale", "mismatch"]) },
) {}
const invalid = () => PlatformEvidenceError.make({ reason: "invalid" });
const mismatch = () => PlatformEvidenceError.make({ reason: "mismatch" });
const stale = () => PlatformEvidenceError.make({ reason: "stale" });
const strict = { onExcessProperty: "error" } as const;
const sameTarget = Schema.toEquivalence(PlatformTarget);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(SelfManifest));

// The coordinator supplies the current verified/<id> bytes from its own
// selected release. Do not infer the Change from a repository or a head.
export const platformTarget = Effect.fn("platform.target")(function* (
  scope: string,
  evidenceBytes: string,
) {
  const proof = yield* Schema.decodeEffect(evidenceCodec)(
    evidenceBytes,
    strict,
  ).pipe(Effect.mapError(invalid));
  if (!proof.selection) return yield* invalid();
  return yield* Schema.decodeEffect(PlatformTarget)({
    scope,
    evidence: hash(evidenceBytes),
    changeId: proof.receipt.changeId,
    candidateHead: proof.candidateHead,
    generation: proof.generation,
  }).pipe(Effect.mapError(invalid));
});

function gatewayMatches(
  data: typeof PlatformEvidence.Type,
  installation: typeof PlatformInstallation.Type,
  plan: Update,
) {
  const { status, promotion, observation } = data;
  return (
    data.origin === installation.origin &&
    status.name === plan.name &&
    status.worker === plan.worker &&
    promotion.version === plan.next &&
    promotion.deployment === status.active.id &&
    observedSwitch(
      status,
      plan.previous,
      plan.next,
      "Laranja promote " + promotion.approval,
    ) &&
    (!observation ||
      (observation.origin === installation.origin &&
        observation.version === plan.next))
  );
}

function runnerMatches(
  { offer, report }: typeof PlatformEvidence.Type,
  { manifest, lease }: Update,
) {
  return (
    offer.head === manifest.head &&
    offer.candidate === manifest.cliDigest &&
    offer.current !== offer.candidate &&
    offer.expires <= lease.expires &&
    (!report ||
      (report.id === offer.id &&
        report.head === offer.head &&
        report.current === offer.current &&
        report.candidate === offer.candidate &&
        report.expires === offer.expires))
  );
}
function runnerView({
  offer,
  report,
}: typeof PlatformEvidence.Type): typeof PlatformRelease.Type.runner {
  const { id } = offer;
  switch (report?.phase) {
    case "activated":
      return { id, phase: "activated", digest: offer.candidate };
    case "restored":
      return { id, phase: "restored", digest: offer.current };
    case "failed":
      return { id, phase: "failed", digest: null };
    case undefined:
    case "expired":
    case "requested":
    case "staged":
      return { id, phase: "unknown", digest: null };
  }
}

function timely(
  observedAt: typeof PlatformEvidence.Type.observedAt,
  time: DateTime.Utc,
) {
  return (
    observedAt <= time.epochMilliseconds &&
    time.epochMilliseconds - observedAt < 60_000
  );
}
function fresh(
  { observedAt, offer, report }: typeof PlatformEvidence.Type,
  time: DateTime.Utc,
) {
  const now = time.epochMilliseconds;
  return (
    timely(observedAt, time) &&
    offer.expires > now &&
    offer.expires <= observedAt + 3_600_000 &&
    report?.phase !== "expired"
  );
}

const verifiedPlan = Effect.fnUntraced(function* (
  data: Pick<typeof PlatformEvidence.Type, "plan" | "manifest">,
  approved: typeof PlatformApproval.Type,
  now: DateTime.Utc,
) {
  if (hash(data.plan) !== approved.approval) return yield* mismatch();
  const plan = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    data.plan,
    strict,
  ).pipe(Effect.mapError(invalid));
  const { manifest, lease } = plan;
  if (lease.expires <= now.epochMilliseconds) return yield* stale();
  if (
    lease.phase !== "ready" ||
    !lease.resources ||
    lease.branch !== "main" ||
    plan.account !== approved.installation.account ||
    plan.worker !== approved.installation.worker ||
    current(plan.previous) === plan.next ||
    !matches(plan, manifest.moduleDigest, approved.installation.account) ||
    manifest.head !== approved.target.candidateHead ||
    (yield* encodeManifest(manifest).pipe(Effect.mapError(invalid))) !==
      data.manifest
  )
    return yield* mismatch();
  return plan;
});
const sameDeployment = Schema.toEquivalence(Deployment);

// Check the independently approved plan immediately before activation. Caller
// authentication, grants and the current selection stay with the coordinator.
// Recovery and reporting do not need a current promotion decision.
export const verifyPlatformActivation = Effect.fn("platform.preflight")(
  function* (
    input: unknown,
    expected: typeof PlatformTarget.Type,
    approved: typeof PlatformApproval.Type,
    now: DateTime.Utc,
    report: typeof RunnerStatus.Type,
  ) {
    if (!sameTarget(expected, approved.target)) return yield* mismatch();
    const data = yield* Schema.decodeUnknownEffect(PlatformActivation)(
      input,
      strict,
    ).pipe(Effect.mapError(invalid));
    const plan = yield* verifiedPlan(data, approved, now);
    if (data.kind === "gateway") {
      if (
        !timely(data.observedAt, now) ||
        !sameDeployment(data.live, plan.previous)
      )
        return yield* stale();
      return approved;
    }
    const snapshot = { ...data, target: expected, report };
    if (
      !fresh(snapshot, now) ||
      (report?.phase !== "staged" && report?.phase !== "requested")
    )
      return yield* stale();
    if (
      data.promotion.approval !== approved.approval ||
      !gatewayMatches(snapshot, approved.installation, plan) ||
      !runnerMatches(snapshot, plan)
    )
      return yield* mismatch();
    return approved;
  },
);

// Re-reading a report can change its outcome, never the release identity.
const encodeIdentity = Schema.encodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      target: PlatformTarget,
      promotion: Promotion,
      offer,
    }),
  ),
);

export const verifyPlatformEvidence = Effect.fn("platform.verify")(function* (
  input: unknown,
  expected: typeof PlatformTarget.Type,
  installation: typeof PlatformInstallation.Type,
  now: DateTime.Utc,
) {
  const data = yield* Schema.decodeUnknownEffect(PlatformEvidence)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  const { target, observedAt, offer, promotion } = data;
  if (!sameTarget(target, expected)) return yield* mismatch();
  const plan = yield* verifiedPlan(
    data,
    { target, installation, approval: promotion.approval },
    now,
  );
  const { manifest } = plan;
  if (!fresh(data, now)) return yield* stale();
  if (!gatewayMatches(data, installation, plan) || !runnerMatches(data, plan))
    return yield* mismatch();

  const identity = yield* encodeIdentity({ target, promotion, offer }).pipe(
    Effect.mapError(invalid),
  );
  return PlatformRelease.make({
    target,
    releaseId: releaseId.make(hash(identity)),
    approval: promotion.approval,
    fingerprint: manifest.fingerprint,
    gateway: {
      version: plan.next,
      deployment: promotion.deployment,
      digest: manifest.moduleDigest,
      phase: data.observation ? "observed" : "unknown",
    },
    runner: runnerView(data),
    observedAt,
  });
});
