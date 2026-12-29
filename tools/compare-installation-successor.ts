import { type DateTime, Effect, Schema } from "effect";

import { ClaimedOwnerRecord } from "../src/hosts/first-owner.ts";
import { PlatformEvidence } from "../src/hosts/platform-evidence.ts";
import {
  current,
  Deployment,
  SelfManifest,
  Update,
} from "../src/hosts/platform-receipts.ts";
import {
  comparePlatformStamp,
  PlatformStampRecord,
} from "../src/hosts/platform-stamp.ts";
import { ProvisioningRetirement } from "../src/hosts/provisioning-retirement.ts";
import { VerificationPin } from "../src/hosts/verify-installation.ts";
import { PlanError, SourceAlias } from "../src/preview-plan/index.ts";

// Retain these together at installation verification, independently of the
// successor. The installer pin alone cannot identify a deployment or repository.
const { worker, name, bucket } = Update.fields;
export const InstalledBaseline = Schema.Struct({
  pin: VerificationPin,
  owner: ClaimedOwnerRecord,
  retirement: ProvisioningRetirement,
  worker,
  name,
  bucket,
  deployment: Deployment,
  arch: SelfManifest.fields.arch,
  source: SourceAlias,
});

const strict = { onExcessProperty: "error" } as const;
const refused = () => PlanError.make({ phase: "evidence" });
const sameDeployment = Schema.toEquivalence(Deployment);
const sameSource = Schema.toEquivalence(SourceAlias);
const sameScope = Schema.toEquivalence(SourceAlias.fields.scope);

function sameInstallation(
  { pin, owner, retirement, worker }: typeof InstalledBaseline.Type,
  { issuer, audience, approved }: typeof PlatformStampRecord.Type,
) {
  const { reservation } = owner;
  const { installation } = approved;
  const { target } = reservation;
  const { release } = pin;
  return (
    target.host === release.host &&
    target.account === release.account &&
    target.version === release.version &&
    reservation.plan === release.plan &&
    owner.boundAt * 1000 < retirement.checkedAt &&
    retirement.scope === pin.platform?.scope &&
    retirement.version === release.version &&
    retirement.epoch === pin.epoch &&
    approved.target.scope === retirement.scope &&
    issuer === reservation.issuer &&
    audience === reservation.audience &&
    installation.account === release.account &&
    installation.origin === "https://" + release.host &&
    installation.worker === worker
  );
}

function sameRepository(
  { pin, source }: typeof InstalledBaseline.Type,
  main: typeof PlatformStampRecord.Type.main,
) {
  const { candidate } = main.inputs.subject;
  return (
    main.baseline === pin.release.revision &&
    source.provider === "github" &&
    candidate.source !== null &&
    sameSource(source, candidate.source) &&
    sameScope(source.scope, candidate.scope)
  );
}

// Historical equality only. Never infer a live grant or a deployment decision.
export const compareInstallationSuccessor = Effect.fn(
  "installation.compareSuccessor",
)(
  function* (
    baseline: unknown,
    record: unknown,
    reports: unknown,
    capturedAt: DateTime.Utc,
  ) {
    const installed = yield* Schema.decodeUnknownEffect(InstalledBaseline)(
      baseline,
      strict,
    );
    const saved = yield* Schema.decodeUnknownEffect(PlatformStampRecord)(
      record,
      strict,
    );
    const data = yield* Schema.decodeUnknownEffect(PlatformEvidence)(
      reports,
      strict,
    );
    const plan = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
      data.plan,
      strict,
    );
    const { release } = installed.pin;
    if (
      !sameInstallation(installed, saved) ||
      !sameRepository(installed, saved.main) ||
      installed.retirement.checkedAt >= data.observedAt ||
      plan.name !== installed.name ||
      plan.bucket !== installed.bucket ||
      !sameDeployment(plan.previous, installed.deployment) ||
      current(installed.deployment) !== release.gatewayVersion ||
      plan.recoveryDigest !== release.moduleDigest ||
      data.offer.current !== release.cliDigest ||
      plan.manifest.arch !== installed.arch
    )
      return yield* refused();
    return yield* comparePlatformStamp(saved, data, capturedAt);
  },
  (effect) =>
    effect.pipe(
      Effect.mapError(refused),
      Effect.catchDefect(() => Effect.fail(refused())),
    ),
);
