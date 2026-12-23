import { createHash } from "node:crypto";

import { Schema } from "effect";

import { PreviewReceipt, Proposal } from "../preview-plan/index.ts";

const { artifactDigest } = PreviewReceipt.fields;
export const Generation = Schema.Int.check(
  Schema.isGreaterThanOrEqualTo(0),
).pipe(Schema.brand("ReleaseGeneration"));
export const Key = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("PreviewKey"),
);
export const Ticket = Schema.Struct({
  key: Key,
  artifactDigest,
  expires: Schema.Int.check(Schema.isGreaterThan(0)).pipe(
    Schema.brand("PreviewExpiry"),
  ),
});
export const EvidenceId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("EvidenceId"));
export const State = Schema.Struct({
  generation: Generation,
  current: Schema.NullOr(artifactDigest),
  previous: Schema.NullOr(artifactDigest),
  currentEvidence: Schema.optionalKey(EvidenceId),
  previousEvidence: Schema.optionalKey(EvidenceId),
}).check(
  Schema.makeFilter((s) =>
    s.generation === 0
      ? s.current === null && s.previous === null
      : s.current !== null && s.current !== s.previous,
  ),
);
export const Bundle = Schema.Struct({
  html: Schema.NonEmptyString,
  css: Schema.NullOr(Schema.String),
});
export const Submission = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("SubmissionDigest"));
export const Report = Schema.Struct({
  changeId: Proposal.fields.changeId,
  version: Proposal.fields.version,
  proposalDigest: PreviewReceipt.fields.proposalDigest,
  head: PreviewReceipt.fields.head,
  root: PreviewReceipt.fields.root.check(Schema.isMaxLength(4096)),
});
export const submissionDigest = ({
  proposalDigest,
  root,
}: typeof Report.Type) =>
  Submission.make(
    createHash("sha256")
      .update(proposalDigest + "\0" + root)
      .digest("hex"),
  );
export const Receipt = Schema.Struct({ ...Report.fields, ...Ticket.fields });
export const Registration = Schema.Struct({
  action: Schema.Literal("register"),
  receipt: Receipt,
  candidateHead: Report.fields.head,
  generation: Generation,
});
export const Registered = Schema.Struct({ evidence: EvidenceId });
export const Recent = Schema.Array(Receipt).check(Schema.isMaxLength(12));
export const ListedPreview = Schema.Struct({
  ...Receipt.fields,
  url: Schema.String,
  nextAction: Schema.Literal("review-outcome"),
});
export function previewList(
  rows: typeof Recent.Type,
  endpoint: URL,
): { previews: readonly (typeof ListedPreview.Type)[] } {
  return {
    previews: rows.map((r) => ({
      ...r,
      url: endpoint.origin + "/p/" + r.key + "/",
      nextAction: "review-outcome",
    })),
  };
}
export const Command = Schema.Union([
  Schema.Struct({ action: Schema.Literal("record"), receipt: Receipt }),
  Schema.Struct({
    action: Schema.Literal("preview"),
    artifactDigest,
    ...Bundle.fields,
    submission: Schema.optionalKey(Submission),
  }),
  Schema.Struct({ action: Schema.Literal("status") }),
  Schema.Struct({
    action: Schema.Literal("promote"),
    key: Key,
    evidence: EvidenceId,
    candidateHead: Report.fields.head,
    generation: Generation,
  }),
  Schema.Struct({ action: Schema.Literal("rollback"), generation: Generation }),
]);

export const Lookup = Schema.Struct({
  action: Schema.Literal("lookup"),
  submission: Submission,
  artifactDigest,
});
export const WireCommand = Schema.Union([Lookup, Registration, Command]);
