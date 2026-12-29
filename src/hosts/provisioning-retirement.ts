import { Clock, Context, Effect, Option, Schema } from "effect";

import { OwnerRecord } from "./first-owner.ts";
import { hash } from "./import-site.ts";
import {
  InstallationIdentities,
  InstallationRoleReport,
  InstallationRoleVerifier,
  verifyInstallationRolesFor,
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

const custody = {
  account: InstallationTarget.fields.account,
  principal,
  credential,
  holders,
  workloadReadable: Schema.Literal(false),
};

// A span attests every instant in [from, until), including indirect access.
// No samples of the current inventory can supply missing history.
export const ProvisioningHistory = Schema.Struct({
  verified: Schema.Struct({
    pin: VerificationPin,
    installation: InstallationVerification,
    owner: OwnerRecord,
    checkedAt: time,
  }),
  spans: Schema.NonEmptyArray(
    Schema.Struct({
      position,
      from: time,
      until: time,
      ...custody,
    }),
  ).check(Schema.isMaxLength(256)),
  terminal: Schema.Struct({ at: time, ...custody }),
});

// Retained independently of the export. Revocation is terminal and must
// have been confirmed by the issuer, not inferred from missing privileges.
export const ProvisioningCheckpoint = Schema.Struct({
  pin: VerificationPin,
  principal,
  credential,
  issuedAt: time,
  verifiedEpoch: VerificationPin.fields.epoch,
  transition: Schema.Literal("retirement-only"),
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
export const ProvisioningHistoryJson = Schema.String.check(
  Schema.isMaxLength(128 * 1024),
).pipe(Schema.decodeTo(Schema.fromJsonString(ProvisioningHistory)));
const read = Schema.decodeUnknownOption(ProvisioningCheckpoint, strict);
const registry = Schema.decodeUnknownOption(InstallationIdentities, strict);
const sameTarget = Schema.toEquivalence(InstallationTarget);
const samePin = Schema.toEquivalence(VerificationPin);
const sameCheckpoint = Schema.toEquivalence(ProvisioningCheckpoint);

function complete(
  checkpoint: typeof ProvisioningCheckpoint.Type,
  { spans, terminal }: typeof ProvisioningHistory.Type,
) {
  const { pin, principal, credential, issuedAt, confirmedAt, through } =
    checkpoint;
  const matches = (
    entry: Pick<typeof terminal, "account" | "principal" | "credential">,
  ) =>
    entry.account === pin.release.account &&
    entry.principal === principal &&
    entry.credential === credential;
  if (
    spans.length !== through ||
    terminal.at !== confirmedAt ||
    !matches(terminal)
  )
    return false;
  let next = issuedAt;
  for (const [index, span] of spans.entries()) {
    if (
      span.position !== index + 1 ||
      span.from !== next ||
      span.until <= span.from ||
      !matches(span)
    )
      return false;
    next = span.until;
  }
  return next === confirmedAt;
}

function consistent(
  checkpoint: typeof ProvisioningCheckpoint.Type,
  history: typeof ProvisioningHistory.Type,
) {
  const { pin, issuedAt, revokedAt, confirmedAt } = checkpoint;
  const { checkedAt, installation, owner, pin: prior } = history.verified;
  return (
    !!pin.platform &&
    prior.epoch === checkpoint.verifiedEpoch &&
    prior.epoch + 1 === pin.epoch &&
    samePin({ ...prior, epoch: pin.epoch }, pin) &&
    sameTarget(installation, owner.reservation.target) &&
    installation.claim === "claimed" &&
    owner.state === "claimed" &&
    issuedAt <= owner.reservation.openedAt * 1000 &&
    owner.boundAt * 1000 <= checkedAt &&
    checkedAt < revokedAt &&
    revokedAt <= confirmedAt &&
    complete(checkpoint, history)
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
  const checkpoint = Option.getOrUndefined(read(audit.current()));
  const bytes = audit.history();
  if (!checkpoint || typeof bytes !== "string") return yield* unavailable();
  const history = yield* Schema.decodeEffect(ProvisioningHistoryJson)(
    bytes,
    strict,
  );
  if (
    provisioningHistoryDigest(bytes) !== checkpoint.historyDigest ||
    (yield* Schema.encodeEffect(ProvisioningHistoryJson)(history)) !== bytes ||
    !consistent(checkpoint, history)
  )
    return yield* unavailable();

  const report = yield* verifyInstallationRolesFor(history.verified.owner).pipe(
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
