import { Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { ReviewSubject } from "./review-floor.ts";
import {
  ReviewDispatch,
  ReviewSubmission,
  reviewerRefusal,
} from "./review-submit.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
// This is a separate record of a narrow check. The host must keep its
// dispatch out of the full-review submission path.
const Followup = Schema.Struct({
  original: ReviewDispatch,
  authors: Schema.Array(ReviewDispatch.fields.identity).check(
    Schema.isMinLength(1),
  ),
  outcome: Schema.Literal("resolved"),
  submission: ReviewSubmission,
  next: ReviewSubject,
  delta: digest.pipe(Schema.brand("ReviewDeltaDigest")),
  verification: digest.pipe(Schema.brand("ReviewCheckDigest")),
  check: Schema.TaggedUnion({
    wording: { checkedBy: ReviewDispatch.fields.principal },
    blocker: {
      recheck: Schema.Struct({
        ...ReviewDispatch.fields,
        purpose: Schema.Literal("focused"),
      }),
    },
  }),
});
const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(Followup, strict);
const same = Schema.toEquivalence(ReviewSubject);
const sameRole = Schema.toEquivalence(ReviewDispatch.fields.role);
const snapshot = Option.liftThrowable((value: typeof ReviewSubject.Type) =>
  structuredClone(value),
);
type Host = {
  // Under the operator fence, authenticate the old journal entry, complete
  // delta, all authors on both heads, continuing authority, all findings
  // and the actual check evidence.
  // Return null on changed risk, unrelated edits or required full review.
  readonly current: () => unknown;
};

function sameCandidate({
  authors,
  original,
  submission,
  next,
}: typeof Followup.Type) {
  const prior = original.subject;
  const { revision, generation } = next.candidate;
  if (
    reviewerRefusal(original) ||
    authors.includes(original.identity) ||
    !same(prior, submission.subject) ||
    prior.diff === next.diff ||
    prior.candidate.revision === revision ||
    prior.candidate.generation + 1 !== generation ||
    !same(next, {
      ...prior,
      diff: next.diff,
      candidate: { ...prior.candidate, revision, generation },
    })
  )
    return false;
  return true;
}

function matches({ original, submission, next, check }: typeof Followup.Type) {
  if (check._tag === "wording")
    return submission.verdict === "approved-with-observations";
  const { recheck } = check;
  return (
    submission.verdict === "changes-requested" &&
    same(recheck.subject, next) &&
    recheck.identity === original.identity &&
    recheck.principal === original.principal &&
    sameRole(recheck.role, original.role) &&
    recheck.dispatchId !== original.dispatchId &&
    recheck.provenance !== original.provenance &&
    recheck.authority !== original.authority &&
    recheck.receivedAt > original.receivedAt
  );
}

// Preserve both heads and the finding. Never manufacture a verdict or
// count a focused reply toward the critical preset.
export const reviewFollowup = (
  host: Host,
  subject: typeof ReviewSubject.Type,
) => {
  const pin = snapshot(subject);
  return Effect.try({
    try: () => {
      const expected = pin.pipe(
        Option.flatMap(Schema.decodeOption(ReviewSubject, strict)),
        Option.getOrThrow,
      );
      const record = Option.getOrThrow(decode(host.current()));
      if (
        !same(expected, record.next) ||
        !sameCandidate(record) ||
        !matches(record)
      )
        throw new Error("Unverified review follow-up");
      return record;
    },
    catch: () => PlanError.make({ phase: "verify" }),
  });
};
