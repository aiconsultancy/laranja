import { Effect, Schema } from "effect";

import {
  Evidence,
  EvidenceId,
  ReleaseError,
  isCurrentWithEvidence,
  promotionOffer,
  sameReceipt,
  type Receipt,
  type State,
} from "../release/index.ts";
import type { verifier } from "./access.ts";
import { releaseSelection, ReleaseSelection } from "./change-coordinator.ts";
import { blockedPromotion } from "./handover.ts";
import { hash } from "./import-site.ts";
import type { Store } from "./store.ts";

// Shared by the gateway and environment coordinator. The gateway derives
// the selection from the journal, outside the public registration schema.
const StoredEvidence = Schema.Struct({
  ...Evidence.fields,
  selection: Schema.optionalKey(ReleaseSelection),
});
export const evidenceCodec = Schema.fromJsonString(StoredEvidence);
export const sameSelection = Schema.toEquivalence(
  Schema.UndefinedOr(ReleaseSelection),
);
export const evidencePath = (id: typeof EvidenceId.Type) => "verified/" + id;
export const isReleaseError = Schema.is(ReleaseError);
export const releaseFailure = (cause: unknown) =>
  isReleaseError(cause) ? cause : ReleaseError.make({ reason: "unavailable" });
export const readEvidence = Effect.fn("gateway.readEvidence")(function* (
  store: Store,
  id: typeof EvidenceId.Type,
) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(evidencePath(id)),
    catch: releaseFailure,
  });
  if (!item) return yield* ReleaseError.make({ reason: "evidence-missing" });
  const body = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: releaseFailure,
  });
  if (hash(body) !== id)
    return yield* ReleaseError.make({ reason: "unavailable" });
  return yield* Schema.decodeEffect(evidenceCodec)(body, {
    onExcessProperty: "error",
  });
}, Effect.mapError(releaseFailure));

// This expiring index only discovers evidence. Promotion still validates the
// immutable proof and active receipt against the current actor and generation.
export const offerPath = (
  receipt: typeof Receipt.Type,
  generation: typeof State.Type.generation,
) =>
  "automatic/offers/" + hash([receipt.key, receipt.head, generation].join("/"));
export const reviewOffer = Effect.fn("gateway.offer")(
  function* (
    store: Store,
    actor: Effect.Success<ReturnType<ReturnType<typeof verifier>>>,
    state: typeof State.Type,
    receipt: typeof Receipt.Type,
  ) {
    if (isCurrentWithEvidence(state, receipt.artifactDigest))
      return blockedPromotion("already-current");
    const selection = yield* releaseSelection(store, actor, receipt);
    const index = yield* Effect.tryPromise({
      try: () => store.get(offerPath(receipt, state.generation)),
      catch: releaseFailure,
    });
    if (!index) return blockedPromotion("evidence-missing");
    const id = yield* Schema.decodeEffect(EvidenceId)(
      yield* Effect.tryPromise({
        try: () => index.text(),
        catch: releaseFailure,
      }),
    );
    const proof = yield* readEvidence(store, id);
    if (
      !sameSelection(selection, proof.selection) ||
      proof.generation !== state.generation ||
      !sameReceipt(proof.receipt, receipt)
    )
      return blockedPromotion("evidence-mismatch");
    const evidence = { id, candidateHead: proof.candidateHead };
    if (!actor.allowed("promote"))
      return blockedPromotion(
        actor.canVerify(proof.verifier)
          ? "promotion-not-permitted"
          : "verifier-not-independent",
        evidence,
      );
    const promotion = promotionOffer(state, receipt, id, proof, actor);
    return promotion
      ? { evidence, promotion }
      : blockedPromotion("verifier-not-independent", evidence);
  },
  Effect.catch((cause) =>
    Effect.succeed(
      isReleaseError(cause) && cause.reason === "evidence-mismatch"
        ? { ...blockedPromotion("evidence-mismatch"), withheld: true }
        : blockedPromotion("unavailable"),
    ),
  ),
);
