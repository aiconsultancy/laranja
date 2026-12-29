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
export const DecisionEvent = Schema.Struct({
  ...DecisionRecord.fields,
  reportedBy: Principal,
  action: ChangeDecision.fields.action,
  candidateId: CandidateId,
  sequence: ChangeSequence,
});
export const PreviewFailure = Schema.Literals([
  "verifier-revoked",
  "preview-expired",
  "preview-missing",
  "receipt-mismatch",
  "check-unavailable",
]);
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
      Schema.Struct({ status: Schema.Literal("stale") }),
      Schema.Struct({
        status: Schema.Literal("unavailable"),
        reason: Schema.optionalKey(PreviewFailure),
      }),
    ]),
  ),
});
const PreviewSettings = Schema.Struct({
  origin: Schema.Literal("site-policy"),
  environment: Schema.Literal("preview"),
  canReport: Schema.Boolean,
  canApprove: Schema.Boolean,
  canSelect: Schema.Boolean,
  canVerify: Schema.Boolean,
});
export const ChangeStreamId = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ChangeStreamId"));
export const Comparison = Schema.Struct({
  scope: ChangeScope,
  proposal: Proposal,
  proposalDigest,
  sequence: ChangeSequence,
  review: ReviewDigest,
  reportedBy: Principal,
  streamId: Schema.optionalKey(ChangeStreamId),
  settings: Schema.optionalKey(PreviewSettings),
  history: DecisionEvent.pipe(Schema.Array, Schema.optionalKey),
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
// Older clients reject extra fields, including on successful write replies.
// Keep both opt-ins so a new client requesting history still sees previews on
// gateways that only recognise the original preview header.
export const previewHeader = "X-Laranja-Previews";
export const historyHeader = "X-Laranja-History";
export function comparisonReply(
  request: Request,
  view: typeof Comparison.Type,
) {
  const previews = request.headers.get(previewHeader) === "1";
  if (previews && request.headers.get(historyHeader) === "1") return view;
  const {
    streamId: _streamId,
    history: _history,
    settings: _settings,
    candidates,
    ...base
  } = view;
  return {
    ...base,
    candidates: candidates.map(({ preview, ...row }) => {
      if (!previews || !preview) return row;
      if (preview.status === "unavailable")
        return { ...row, preview: { status: preview.status } };
      return { ...row, preview };
    }),
  };
}

export type ChangeCall = (
  input: typeof ChangeQuery.Type | typeof ChangeDecision.Type,
) => Effect.Effect<typeof Comparison.Type, Response>;

const sameScope = Schema.toEquivalence(ChangeScope);
export function selectedPin(
  view: typeof Comparison.Type,
  id: typeof CandidateId.Type,
) {
  const { selection } = view;
  const rows = view.candidates.filter((r) => r.pin.candidateId === id);
  const [row] = rows;
  if (
    !selection?.current ||
    selection.candidateId !== id ||
    rows.length !== 1 ||
    !row?.available ||
    row.approvalStatus !== "current"
  )
    return;
  const { pin, approval } = row;
  if (
    !approval ||
    approval.by === selection.by ||
    approval.revision !== pin.revision ||
    approval.generation !== pin.generation ||
    selection.revision !== pin.revision ||
    selection.generation !== pin.generation
  )
    return;
  return matchesSource(pin, view) ? pin : undefined;
}

function matchesSource(
  pin: typeof CandidatePin.Type,
  { scope, proposal, proposalDigest }: typeof Comparison.Type,
) {
  return (
    pin.changeId === proposal.changeId &&
    pin.version === proposal.version &&
    pin.proposalDigest === proposalDigest &&
    pin.revision !== pin.base &&
    pin.source !== null &&
    pin.source.provider !== "local-git" &&
    sameScope(scope, pin.scope) &&
    sameScope(scope, pin.source.scope)
  );
}
