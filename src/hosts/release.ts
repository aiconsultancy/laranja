import { createHash } from "node:crypto";

import { Schema } from "effect";

import {
  Receipt,
  Registration,
  EvidenceId,
  ReleaseCommand,
  Ticket,
  type Report,
} from "../release/index.ts";

export {
  EvidenceId,
  Generation,
  Key,
  Receipt,
  Registration,
  Report,
  State,
  Ticket,
} from "../release/index.ts";

const { artifactDigest } = Ticket.fields;
// Direct archives compare the exact JSON encoding, including field order.
export const Bundle = Schema.Struct({
  html: Schema.NonEmptyString,
  css: Schema.NullOr(Schema.String),
});
export const Submission = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("SubmissionDigest"));
export const submissionDigest = ({
  proposalDigest,
  root,
}: typeof Report.Type) =>
  Submission.make(
    createHash("sha256")
      .update(proposalDigest + "\0" + root)
      .digest("hex"),
  );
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
  ReleaseCommand,
]);

export const Lookup = Schema.Struct({
  action: Schema.Literal("lookup"),
  submission: Submission,
  artifactDigest,
});
export const WireCommand = Schema.Union([Lookup, Registration, Command]);
