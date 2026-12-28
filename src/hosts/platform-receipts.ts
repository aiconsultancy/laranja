import { Schema } from "effect";

import { Build, Revision } from "../preview-plan/index.ts";
import { Ticket } from "../release/index.ts";
import { uuid, Version } from "./gateway-version.ts";
import { CliDigest } from "./runner.ts";

// Shared by the independent updater and the read-only environment verifier.
// Keep CLI dependencies and mutable provider calls outside these receipts.
export const image =
  "oven/bun@sha256:87bb0c95059d336a4f0eeb75385e4035a6027e7323ac0d91587c2fa83e44123d";
export const manifestFields = {
  head: Revision,
  fingerprint: Build.fields.fingerprint,
  moduleDigest: Build.fields.moduleDigest,
  cliDigest: CliDigest,
  arch: Schema.Literals(["arm64", "x64"]),
  os: Schema.Literal("linux"),
  image: Schema.Literal(image),
};
export const SelfManifest = Schema.Struct({
  ...manifestFields,
  profile: Schema.optionalKey(Schema.Never),
});

export const account = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}$/),
).pipe(Schema.brand("CloudflareAccountId"));
export const ZoneId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{32}$/),
).pipe(Schema.brand("ZoneId"));
export const Bucket = Schema.String.check(
  Schema.isPattern(/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/),
).pipe(Schema.brand("ArchiveBucket"));
const resourceId = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9-]{1,128}$/),
);
export const Resources = Schema.Struct({
  domain: resourceId,
  application: resourceId,
  token: resourceId,
});
export const Branch = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_][a-zA-Z0-9_./-]{0,199}$/),
  Schema.makeFilter(
    (value) =>
      !value.includes("..") &&
      value
        .split("/")
        .every(
          (part) =>
            part.length > 0 &&
            !part.startsWith(".") &&
            !part.endsWith(".lock") &&
            !part.endsWith("."),
        ),
  ),
).pipe(Schema.brand("WatchedBranch"));

export const zone = Schema.String.check(
  Schema.isPattern(/^(?=.{1,209}$)(?:[a-z0-9][a-z0-9-]{0,62}\.)+[a-z]{2,63}$/),
).pipe(Schema.brand("PreviewZone"));
export const Lease = Schema.Struct({
  nonce: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
    Schema.brand("LeaseNonce"),
  ),
  branch: Branch,
  head: Revision,
  account,
  zone,
  fingerprint: Build.fields.fingerprint,
  digest: Build.fields.moduleDigest,
  expires: Ticket.fields.expires,
  phase: Schema.Literals(["starting", "ready", "retiring", "retired"]),
  resources: Schema.optionalKey(Resources),
});
export type Lease = typeof Lease.Type;
const generation = uuid.pipe(Schema.brand("GatewayDeployment"));
const worker = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("GatewayId"),
);
const name = Schema.String.check(
  Schema.isPattern(/^laranja-[a-z0-9-]{1,54}$/),
).pipe(Schema.brand("GatewayName"));
export const approval = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("GatewayApproval"));
export const Deployment = Schema.Struct({
  id: generation,
  versions: Schema.Tuple([
    Schema.Struct({ version_id: Version, percentage: Schema.Literal(100) }),
  ]),
});
export type Deployment = typeof Deployment.Type;
export const Update = Schema.Struct({
  account,
  worker,
  name,
  bucket: Bucket,
  previous: Deployment,
  recoveryDigest: Lease.fields.digest,
  next: Version,
  manifest: SelfManifest,
  lease: Lease,
});
export type Update = typeof Update.Type;

export const current = (d: Deployment) => d.versions[0].version_id;
export const matches = (
  plan: Update,
  digest: typeof Lease.Type.digest,
  site: typeof account.Type,
) => {
  const { lease, manifest } = plan;
  return (
    digest === manifest.moduleDigest &&
    lease.digest === digest &&
    lease.head === manifest.head &&
    lease.fingerprint === manifest.fingerprint &&
    lease.account === site
  );
};

interface History {
  readonly active: Deployment;
  readonly parent: Deployment | undefined;
  readonly message: string | undefined;
}
export function observedSwitch(
  history: History,
  source: Deployment,
  dest: typeof Version.Type,
  message: string,
) {
  return (
    history.active.id !== source.id &&
    history.message === message &&
    history.parent?.id === source.id &&
    current(history.parent) === current(source) &&
    current(history.active) === dest
  );
}
