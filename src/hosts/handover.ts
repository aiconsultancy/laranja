import { Schema } from "effect";

import { EvidenceId, Promote, Receipt, State } from "../release/index.ts";
import { ListedPreview } from "./release.ts";

const EvidenceReference = Schema.Struct({
  id: EvidenceId,
  candidateHead: Receipt.fields.head,
});
const Blocker = Schema.Literals([
  "already-current",
  "evidence-missing",
  "evidence-mismatch",
  "verifier-not-independent",
  "promotion-not-permitted",
  "unavailable",
]);
const NextAction = Schema.Literals([
  "review-outcome",
  "register-evidence",
  "promote",
]);
const HandoverPreview = Schema.Struct({
  ...Receipt.fields,
  url: ListedPreview.fields.url,
  evidence: Schema.NullOr(EvidenceReference),
  outcome: Schema.Literal("unknown"),
  blockers: Schema.Array(Blocker),
  nextActions: Schema.Array(NextAction),
  promotion: Schema.optionalKey(Promote),
}).check(
  Schema.makeFilter(({ key, evidence, nextActions, promotion }) => {
    const offersPromotion = nextActions.includes("promote");
    if (!promotion) return !offersPromotion;
    return (
      offersPromotion &&
      evidence !== null &&
      promotion.key === key &&
      promotion.evidence === evidence.id &&
      promotion.candidateHead === evidence.candidateHead
    );
  }),
);
export const Handover = Schema.Struct({
  previews: Schema.Array(HandoverPreview).check(Schema.isMaxLength(12)),
  production: State.mapFields(
    (fields) => ({ ...fields, rollbackEligible: Schema.Boolean }),
    { unsafePreserveChecks: true },
  ).check(
    Schema.makeFilter(
      ({ rollbackEligible, previous, currentEvidence, previousEvidence }) =>
        !rollbackEligible ||
        (previous !== null &&
          currentEvidence !== undefined &&
          previousEvidence !== undefined),
    ),
  ),
  observation: Schema.Literal("unknown"),
}).check(
  Schema.makeFilter(({ previews, production }) =>
    previews.every(
      ({ promotion }) =>
        !promotion || promotion.generation === production.generation,
    ),
  ),
);

type PromotionReview =
  | {
      readonly evidence: typeof EvidenceReference.Type | null;
      readonly blocker: typeof Blocker.Type;
    }
  | {
      readonly evidence: typeof EvidenceReference.Type;
      readonly promotion: Promote;
    };

export const blockedPromotion = (
  blocker: typeof Blocker.Type,
  evidence: typeof EvidenceReference.Type | null = null,
): PromotionReview => ({ blocker, evidence });

export function handoverPreview(
  receipt: typeof Receipt.Type,
  origin: string,
  review: PromotionReview,
  canRegister: boolean,
): typeof HandoverPreview.Type {
  const nextActions: (typeof NextAction.Type)[] = ["review-outcome"];
  if ("promotion" in review) nextActions.push("promote");
  else if (
    canRegister &&
    (review.blocker === "evidence-missing" ||
      review.blocker === "evidence-mismatch" ||
      review.blocker === "verifier-not-independent")
  )
    nextActions.push("register-evidence");
  return {
    ...receipt,
    url: origin + "/p/" + receipt.key + "/",
    evidence: review.evidence,
    outcome: "unknown",
    blockers: "blocker" in review ? [review.blocker] : [],
    nextActions,
    ...("promotion" in review ? { promotion: review.promotion } : {}),
  };
}
