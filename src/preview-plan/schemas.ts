import { Schema } from "effect";

import { OutcomeGoal } from "./internal/outcome-goal.ts";

export const Revision = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
).pipe(Schema.brand("Revision"));
export const GitRef = Schema.NonEmptyString.check(
  Schema.makeFilter(
    (ref) => !ref.startsWith("-") && !ref.includes(":") && !ref.includes("@{"),
  ),
).pipe(Schema.brand("GitRef"));
const validPath = (path: string) =>
  !path.includes("\\") &&
  !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
  path.split("/").every((p) => p && p !== "." && p !== "..");
export const RepositoryPath = Schema.String.check(
  Schema.makeFilter(validPath),
).pipe(Schema.brand("RepositoryPath"));
export const ServiceRoot = Schema.String.check(
  Schema.makeFilter((path) => path === "." || validPath(path)),
).pipe(Schema.brand("ServiceRoot"));
export const EntryIdentity = Schema.String.check(
  Schema.isPattern(
    /^(?:100644 blob|100755 blob|120000 blob|160000 commit) (?:[a-f0-9]{40}|[a-f0-9]{64})$/,
  ),
).pipe(Schema.brand("EntryIdentity"));
export const UnmatchedCount = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("UnmatchedCount"));
const Candidate = Schema.Struct({
  root: ServiceRoot,
  kind: Schema.Literals(["static", "worker", "package"]),
  action: Schema.Literals(["preview", "unchanged", "review"]),
  reason: Schema.NullOr(RepositoryPath),
});
export type Candidate = typeof Candidate.Type;
export const Plan = Schema.Struct({
  advisory: Schema.Literal(true),
  head: Revision,
  base: Schema.NullOr(Revision),
  unmatched: UnmatchedCount,
  services: Schema.Array(Candidate),
});
export type Plan = typeof Plan.Type;

const text = Schema.NonEmptyString.check(Schema.isPattern(/\S/));
const identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,63}$/),
);
const sha256 = Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/));
export const Proposal = Schema.Struct({
  changeId: identifier.pipe(Schema.brand("ChangeId")),
  version: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("ProposalVersion"),
  ),
  owner: text.pipe(Schema.brand("ProposalOwner")),
  intent: text,
  outcome: text,
  constraints: Schema.Array(text),
  examples: Schema.NonEmptyArray(text),
  evidence: Schema.NonEmptyArray(text),
  outcomeGoal: Schema.optionalKey(OutcomeGoal),
}).check(
  Schema.makeFilter(
    ({ outcomeGoal, owner }) => !outcomeGoal || owner.length <= 128,
  ),
);
export const PreviewReceipt = Schema.Struct({
  proposal: Proposal,
  proposalDigest: sha256.pipe(Schema.brand("ProposalDigest")),
  head: Revision,
  root: ServiceRoot,
  artifactDigest: sha256.pipe(Schema.brand("ArtifactDigest")),
  url: Schema.String.check(
    Schema.isPattern(/^http:\/\/127\.0\.0\.1:[0-9]+\/[a-f0-9]{32}\/$/),
  ).pipe(Schema.brand("PreviewUrl")),
  nextAction: Schema.Literal("review-outcome"),
});

export const Build = Schema.Struct({
  fingerprint: sha256.pipe(Schema.brand("BuildFingerprint")),
  moduleDigest: sha256.pipe(Schema.brand("ModuleDigest")),
  reused: Schema.Boolean,
});
export const WorkerName = Schema.String.check(
  Schema.isPattern(/^laranja-[a-f0-9]{32}$/),
).pipe(Schema.brand("WorkerName"));
export const Hosted = Schema.Struct({
  worker: WorkerName,
  url: Schema.String.check(
    Schema.isPattern(
      /^https:\/\/laranja-[a-f0-9]{32}\.[a-z0-9-]+\.workers\.dev\/$/,
    ),
  ).pipe(Schema.brand("CloudUrl")),
});
const { proposal, proposalDigest, head, root, artifactDigest } =
  PreviewReceipt.fields;
export const BuildReceipt = Schema.Struct({
  proposal,
  proposalDigest,
  head,
  root,
  artifactDigest,
  build: Build,
  nextAction: Schema.Literal("publish-preview"),
});
export const CloudReceipt = Schema.Struct({
  ...BuildReceipt.fields,
  ...Hosted.fields,
  nextAction: Schema.Literal("review-outcome"),
});
