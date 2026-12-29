import { Clock, Context, Effect, Option, Schema } from "effect";

import { OwnerControl, OwnerReservation } from "./first-owner.ts";
import { hash } from "./import-site.ts";
import {
  InstallationIdentities,
  InstallationRoleReport,
  InstallationRoleVerifier,
  verifyInstallationRoles,
} from "./installation-roles.ts";
import { InstallationError, InstallationTarget } from "./installation.ts";
import {
  InstallationVerification,
  VerificationPin,
} from "./verify-installation.ts";

const { principal, credential, holders } =
  InstallationIdentities.fields.provisioner.fields;
const { checkedAt: time } = InstallationRoleReport.fields;
const position = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 256 }),
).pipe(Schema.brand("ProvisioningHistoryPosition"));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("ProvisioningHistoryDigest"),
);

// A span attests every instant in [from, until), including indirect access.
// No samples of the current inventory can supply missing history.
export const ProvisioningHistory = Schema.Struct({
  verified: Schema.Struct({
    pin: VerificationPin,
    installation: InstallationVerification,
    checkedAt: time,
  }),
  spans: Schema.NonEmptyArray(
    Schema.Struct({
      position,
      from: time,
      until: time,
      account: InstallationTarget.fields.account,
      principal,
      credential,
      holders,
      workloadReadable: Schema.Literal(false),
    }),
  ).check(Schema.isMaxLength(256)),
});

// Retained independently of the export. Revocation is terminal and must
// have been confirmed by the issuer, not inferred from missing privileges.
export const ProvisioningCheckpoint = Schema.Struct({
  pin: VerificationPin,
  principal,
  credential,
  issuedAt: time,
  verifiedEpoch: VerificationPin.fields.epoch,
  revokedAt: time,
  confirmedAt: time,
  state: Schema.Literal("revoked"),
  through: position,
  historyDigest: digest,
});
export const provisioningHistoryDigest = (bytes: string) =>
  digest.make(hash("laranja-provisioning-history-v1\n" + bytes));

export class ProvisioningAudit extends Context.Service<
  ProvisioningAudit,
  {
    readonly current: () => unknown;
    readonly history: () => unknown;
  }
>()("laranja/hosts/ProvisioningAudit") {}

const strict = { onExcessProperty: "error" } as const;
const unavailable = () => InstallationError.make({ reason: "evidence" });
const wire = Schema.fromJsonString(ProvisioningHistory);
const read = Schema.decodeUnknownOption(ProvisioningCheckpoint, strict);
const registry = Schema.decodeUnknownOption(InstallationIdentities, strict);
const sameTarget = Schema.toEquivalence(InstallationTarget);
const samePin = Schema.toEquivalence(VerificationPin);
const sameCheckpoint = Schema.toEquivalence(ProvisioningCheckpoint);

function complete(
  checkpoint: typeof ProvisioningCheckpoint.Type,
  spans: typeof ProvisioningHistory.Type.spans,
) {
  const { pin, principal, credential, issuedAt, confirmedAt, through } =
    checkpoint;
  if (spans.length !== through) return false;
  let next = issuedAt;
  for (const [index, span] of spans.entries()) {
    if (
      span.position !== index + 1 ||
      span.from !== next ||
      span.until <= span.from ||
      span.account !== pin.release.account ||
      span.principal !== principal ||
      span.credential !== credential
    )
      return false;
    next = span.until;
  }
  return next === confirmedAt;
}

function consistent(
  checkpoint: typeof ProvisioningCheckpoint.Type,
  { verified, spans }: typeof ProvisioningHistory.Type,
  owner: typeof OwnerReservation.Type,
) {
  const { pin, issuedAt, revokedAt, confirmedAt } = checkpoint;
  const { checkedAt, installation } = verified;
  return (
    !!pin.platform &&
    verified.pin.epoch === checkpoint.verifiedEpoch &&
    verified.pin.epoch < pin.epoch &&
    samePin({ ...verified.pin, epoch: pin.epoch }, pin) &&
    sameTarget(installation, owner.target) &&
    installation.claim === "claimed" &&
    issuedAt <= owner.openedAt * 1000 &&
    issuedAt < checkedAt &&
    checkedAt < revokedAt &&
    revokedAt <= confirmedAt &&
    complete(checkpoint, spans)
  );
}

export const ProvisioningRetirement = Schema.Struct({
  ...InstallationRoleReport.fields,
  provisioning: Schema.Literal("revoked"),
  workloadExposure: Schema.Literal("none"),
});

// Operator-only advisory. Reuse the claimed installation, independent probes,
// ordered clock and four signed service challenges at the new epoch.
export const verifyProvisioningRetirement = Effect.gen(function* () {
  const audit = yield* ProvisioningAudit;
  const roles = yield* InstallationRoleVerifier;
  const owner = yield* Schema.decodeEffect(OwnerReservation)(
    (yield* OwnerControl).reservation,
    strict,
  );
  const checkpoint = Option.getOrUndefined(read(audit.current()));
  const bytes = audit.history();
  if (
    !checkpoint ||
    typeof bytes !== "string" ||
    bytes.length > 128 * 1024 ||
    provisioningHistoryDigest(bytes) !== checkpoint.historyDigest
  )
    return yield* unavailable();
  const history = yield* Schema.decodeEffect(wire)(bytes, strict);
  if (
    (yield* Schema.encodeEffect(wire)(history)) !== bytes ||
    !consistent(checkpoint, history, owner)
  )
    return yield* unavailable();

  const report = yield* verifyInstallationRoles.pipe(
    Effect.provideService(InstallationRoleVerifier, {
      challenge: (role, id) =>
        Effect.flatMap(Clock.currentTimeMillis, (now) =>
          now >= checkpoint.confirmedAt
            ? roles.challenge(role, id)
            : unavailable(),
        ),
      fetchKeys: roles.fetchKeys.bind(roles),
      current: () => {
        const current = Option.getOrUndefined(registry(roles.current()));
        if (
          !current ||
          !samePin(current.pin, checkpoint.pin) ||
          current.provisioner.principal !== checkpoint.principal ||
          current.provisioner.credential !== checkpoint.credential ||
          current.greatestSecond * 1000 > history.verified.checkedAt ||
          audit.history() !== bytes ||
          !Option.exists(read(audit.current()), (latest) =>
            sameCheckpoint(checkpoint, latest),
          )
        )
          return;
        return current;
      },
    }),
  );
  if (report.checkedAt < checkpoint.confirmedAt) return yield* unavailable();
  return ProvisioningRetirement.make({
    ...report,
    provisioning: "revoked",
    workloadExposure: "none",
  });
}).pipe(
  Effect.mapError(unavailable),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
