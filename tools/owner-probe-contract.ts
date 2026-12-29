import { Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import { Version } from "../src/hosts/gateway-version.ts";
import { hash } from "../src/hosts/import-site.ts";
import { Origin } from "../src/hosts/release-origin.ts";
import { Build } from "../src/preview-plan/index.ts";
import { Principal } from "../src/release/index.ts";

// Shared by the independent probe and the isolated coordinator rehearsal.
const Owner = Principal.check(
  Schema.makeFilter((id) => id.startsWith("user:")),
);
// Bun.file also accepts s3:// locations, so only an absolute local path is valid.
export const ProbeFilePath = Schema.String.check(
  Schema.isPattern(/^\/[^\0\r\n]{1,1023}$/),
).pipe(Schema.brand("GatewayProbeFilePath"));
// Rollback can restore an identical version, so only the operator's confirmed
// recovery time tells a fresh owner observation from an earlier one.
// Do not accept Unix seconds as an ineffective January 1970 checkpoint.
export const OwnerAfter = Schema.Int.check(
  Schema.isBetween({
    minimum: 1_000_000_000_000,
    maximum: 8_640_000_000_000_000,
  }),
).pipe(Schema.brand("OwnerRecoveryBoundary"));

export const OwnerTarget = Schema.Struct({
  origin: Origin,
  issuer: Policy.fields.issuer,
  owner: Owner,
});
export const Target = Schema.Struct({
  ...OwnerTarget.fields,
  version: Version,
  digest: Build.fields.moduleDigest,
  bundle: Schema.optionalKey(ProbeFilePath),
  ownerObservation: Schema.optionalKey(ProbeFilePath),
  ownerAfter: Schema.optionalKey(OwnerAfter),
});
export type Target = typeof Target.Type;

export const TargetFingerprint = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("OwnerProbeTargetFingerprint"));
export const targetFingerprint = ({
  origin,
  issuer,
  owner,
  version,
  digest,
}: Pick<Target, "origin" | "issuer" | "owner" | "version" | "digest">) =>
  TargetFingerprint.make(
    hash([origin, issuer, owner, version, digest].join("\n")),
  );

const ownerObservationFields = {
  origin: Origin,
  observedAt: Schema.Int.check(Schema.isGreaterThan(0)),
};
export const OwnerObservation = Schema.Union([
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("identity"),
    servedVersion: Schema.optionalKey(Version),
    principal: Principal,
    read: Schema.Boolean,
  }),
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("access-denied"),
    issuer: Policy.fields.issuer,
  }),
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("gateway-denied"),
    status: Schema.Literals([401, 403]),
  }),
]);

export const ownerFailures = [
  "access-denied",
  "identity-mismatch",
  "gateway-read-denied",
  "gateway-denied",
] as const;
export const Failure = Schema.Literals([
  "unhealthy-status",
  "not-challenged",
  "version-mismatch",
  "digest-mismatch",
  ...ownerFailures,
]);
export const Inconclusive = Schema.Literals([
  "timed-out",
  "unreachable",
  "unexpected-response",
  "unreadable-response",
  "owner-observation-missing",
  "owner-observation-unusable",
  "owner-observation-target-mismatch",
  "owner-observation-version-unconfirmed",
  "owner-observation-version-mismatch",
  "owner-observation-outside-window",
  "credentials-missing",
  "credentials-malformed",
  "credentials-refused",
  "bundle-missing",
  "bundle-unusable",
  "bundle-version-mismatch",
  "served-version-unconfirmed",
]);
const status = Schema.NullOr(
  Schema.Union([
    Schema.Literal(0),
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  ]),
);
export const Verdict = Schema.Union([
  Schema.Struct({
    status,
    verdict: Schema.Literal("pass"),
    reason: Schema.Null,
  }),
  Schema.Struct({ status, verdict: Schema.Literal("fail"), reason: Failure }),
  Schema.Struct({
    status,
    verdict: Schema.Literal("unknown"),
    reason: Inconclusive,
  }),
]);
export type Verdict = typeof Verdict.Type;

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
export const isChallengeStatus = (status: number | null) =>
  status !== null &&
  (status === 401 || status === 403 || redirectStatuses.has(status));
export const isSuccessStatus = (status: number | null) =>
  status !== null && status >= 200 && status < 300;

export const summarise = (checks: Readonly<Record<string, Verdict>>) => {
  const verdicts = Object.values(checks).map(({ verdict }) => verdict);
  if (verdicts.includes("fail")) return "failed";
  return verdicts.includes("unknown") ? "unknown" : "passed";
};
