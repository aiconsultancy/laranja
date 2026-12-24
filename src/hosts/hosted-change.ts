import { type Effect, Schema } from "effect";

import {
  CandidateId,
  CandidatePin,
  Change,
  ChangeScope,
  Proposal,
} from "../preview-plan/index.ts";
import { Principal, Receipt, Ticket } from "../release/index.ts";

export const ChangeSequence = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("ChangeSequence"));
export const ReviewDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ReviewDigest"));

const reason = Schema.NonEmptyString.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(1024),
);
export const ChangeQuery = Schema.Struct({
  changeId: Proposal.fields.changeId,
});
const CandidateReviewInput = Schema.Struct({
  ...ChangeQuery.fields,
  expected: ChangeSequence,
  review: ReviewDigest,
  candidateId: CandidateId,
});
export const DecideCandidate = Schema.Struct({
  ...CandidateReviewInput.fields,
  reason,
});
export const ChangeDecision = Schema.Struct({
  ...DecideCandidate.fields,
  action: Schema.Literals(["approve", "select"]),
});
export const VerifyCandidate = Schema.Struct({
  ...CandidateReviewInput.fields,
  action: Schema.Literal("verify"),
  receipt: Receipt,
});

// The source operator reports observations only. Never import local attributions
// as signed decisions, or accept a proposal amendment through this surface.
export const SyncChange = Schema.Struct({
  action: Schema.Literal("sync"),
  expected: ChangeSequence,
  change: Change,
}).check(
  Schema.makeFilter(
    ({ change }) =>
      change.proposals.length === 1 &&
      change.legacyImports.length === 0 &&
      change.evidence.length === 0 &&
      change.selections.length === 0 &&
      change.candidates.length > 0 &&
      change.candidates.length <= 8 &&
      change.candidates.every(
        ({ source }) =>
          source?.provider === "artifacts" || source?.provider === "github",
      ),
  ),
);
export const ChangeWrite = Schema.Union([
  SyncChange,
  ChangeDecision,
  VerifyCandidate,
]);
const { revision, generation, proposalDigest } = CandidatePin.fields;
export const DecisionRecord = Schema.Struct({
  by: Principal,
  reason,
  revision,
  generation,
});
const CandidateReview = Schema.Struct({
  pin: CandidatePin,
  available: Schema.Boolean,
  approval: Schema.NullOr(DecisionRecord),
  approvalStatus: Schema.Literals(["missing", "current", "stale", "revoked"]),
  blockers: Schema.Array(
    Schema.Literals([
      "source-unavailable",
      "unchanged-base",
      "approval-missing",
      "approval-stale",
      "approval-revoked",
      "independent-selector-required",
      "approval-not-permitted",
      "selection-not-permitted",
      "already-selected",
    ]),
  ),
  nextActions: Schema.Array(ChangeDecision.fields.action),
  preview: Schema.optionalKey(
    Schema.Union([
      Schema.Struct({
        status: Schema.Literal("verified"),
        ticket: Ticket,
        verifier: Principal,
      }),
      Schema.Struct({ status: Schema.Literals(["stale", "unavailable"]) }),
    ]),
  ),
});
export const Comparison = Schema.Struct({
  scope: ChangeScope,
  proposal: Proposal,
  proposalDigest,
  sequence: ChangeSequence,
  review: ReviewDigest,
  reportedBy: Principal,
  candidates: Schema.NonEmptyArray(CandidateReview).check(
    Schema.isMaxLength(8),
  ),
  selection: Schema.NullOr(
    Schema.Struct({
      ...DecisionRecord.fields,
      candidateId: CandidateId,
      current: Schema.Boolean,
    }),
  ),
});
// Clients that predate verified previews reject additional response fields.
// Keep their decision replies readable even after a verifier updates the journal.
export const previewHeader = "X-Laranja-Previews";
export const comparisonReply = (
  request: Request,
  view: typeof Comparison.Type,
) =>
  request.headers.get(previewHeader) === "1"
    ? view
    : {
        ...view,
        candidates: view.candidates.map(
          ({ preview: _preview, ...candidate }) => candidate,
        ),
      };

export type ChangeCall = (
  input: typeof ChangeQuery.Type | typeof ChangeDecision.Type,
) => Effect.Effect<typeof Comparison.Type, Response>;
