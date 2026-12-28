import { Array, Clock, Effect, Schema } from "effect";

import {
  adoptProposal,
  CandidateId,
  Change,
  ChangeActorId,
  ChangeScope,
  currentCandidateEvidence,
  currentProposal,
  currentSelection,
  PlanError,
  Proposal,
  ProposalAdoption,
  ProposalRevision,
} from "../preview-plan/index.ts";
import { Policy, Principal, type verifier } from "./access.ts";
import { hash } from "./import-site.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;

// Trusted host input only. Identity comes from authenticated draft provenance
// and registered source ownership, never from candidate display names.
const human = Principal.check(Schema.isStartingWith("user:"));
const Attribution = Schema.Union([
  Schema.Struct({
    principal: human,
    responsible: Schema.optionalKey(Schema.Never),
  }),
  Schema.Struct({
    principal: Principal.check(Schema.isStartingWith("service:")),
    responsible: human,
  }),
]);
const Context = Schema.Struct({
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  change: Change,
  people: Schema.Array(
    Schema.Struct({ principal: human, person: ChangeActorId }),
  ),
  draftedBy: Attribution,
  authors: Schema.Array(
    Schema.Struct({
      candidateId: CandidateId,
      contributors: Schema.NonEmptyArray(Attribution).check(
        Schema.makeFilter(
          (rows) => new Set(rows.map((r) => r.principal)).size === rows.length,
        ),
      ),
    }),
  ),
  replacement: Proposal,
});
const AmendmentDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("AmendmentDigest"));
const Decision = Schema.Struct({
  review: AmendmentDigest,
  reason: ProposalAdoption.fields.reason,
});
const strict = { onExcessProperty: "error" } as const;
const sameScope = Schema.toEquivalence(ChangeScope);
const encode = Schema.encodeEffect(Schema.fromJsonString(Context));
const encodeProposal = Schema.encodeEffect(Schema.fromJsonString(Proposal));
const invalid = () => PlanError.make({ phase: "proposal" });

function compare(left: string, right: string) {
  return left === right ? 0 : left < right ? -1 : 1;
}

// Resolve only the identities used in this review. A service has exactly one
// accountable person in this snapshot, including across candidate boundaries.
function resolvePeople(
  input: typeof Context.Type,
  reviewer: typeof Principal.Type,
) {
  const mapping = new Map(
    input.people.map(({ principal, person }) => [principal, person]),
  );
  const person = mapping.get(reviewer);
  if (!person || mapping.size !== input.people.length) return;
  const principals = new Set([reviewer]);
  const responsible = new Map<
    typeof Principal.Type,
    typeof ChangeActorId.Type
  >();
  for (const author of [
    input.draftedBy,
    ...input.authors.flatMap((row) => row.contributors),
  ]) {
    const principal = author.responsible ?? author.principal;
    const contributor = mapping.get(principal);
    const previous = responsible.get(author.principal);
    if (
      !contributor ||
      contributor === person ||
      (previous && previous !== contributor)
    )
      return;
    responsible.set(author.principal, contributor);
    principals.add(principal);
  }
  const people = input.people
    .filter((row) => principals.has(row.principal))
    .sort((a, b) => compare(a.principal, b.principal));
  return { people, person };
}

const prepare = Effect.fnUntraced(function* (input: unknown, actor: Actor) {
  const decoded = yield* Schema.decodeUnknownEffect(Context)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  const resolved = resolvePeople(decoded, actor.principal);
  const { issuer, audience, change, draftedBy, replacement } = decoded;
  if (
    !actor.changeScope ||
    !sameScope(actor.changeScope, change.scope) ||
    issuer !== actor.issuer ||
    audience !== actor.audience ||
    !actor.principal.startsWith("user:") ||
    !resolved ||
    !actor.canApproveChange(actor.principal)
  )
    return yield* PlanError.make({ phase: "grant" });
  const authors = decoded.authors
    .map((row) => ({
      ...row,
      contributors: Array.sort(
        row.contributors,
        (a: typeof Attribution.Type, b: typeof Attribution.Type) =>
          compare(a.principal, b.principal),
      ),
    }))
    .sort((a, b) => compare(a.candidateId, b.candidateId));
  const context = Context.make({
    ...decoded,
    people: resolved.people,
    authors,
  });
  const attributed = new Set(authors.map((entry) => entry.candidateId));
  if (
    authors.length !== attributed.size ||
    authors.length !== change.candidates.length ||
    change.candidates.some((entry) => !attributed.has(entry.candidateId))
  )
    return yield* invalid();
  const prior = currentProposal(change);
  if (
    replacement.changeId !== change.changeId ||
    replacement.version <= prior.proposal.version
  )
    return yield* invalid();
  const encoded = yield* encode(context).pipe(Effect.mapError(invalid));
  const bytes = yield* encodeProposal(replacement).pipe(
    Effect.mapError(invalid),
  );
  const proposal = ProposalRevision.make({
    proposal: replacement,
    proposalDigest: ProposalRevision.fields.proposalDigest.make(hash(bytes)),
  });
  return {
    change,
    proposal,
    context,
    reviewer: resolved.person,
    bytes,
    impact: {
      review: AmendmentDigest.make(hash(actor.principal + "\u0000" + encoded)),
      draftedBy,
      authors,
      prior,
      proposal,
      staleEvidence: currentCandidateEvidence(change),
      staleSelection: currentSelection(change),
    },
  };
});

/** Offline review. No persisted change, integration or release decision. */
export const reviewAmendment = Effect.fn("change.reviewAmendment")(function* (
  input: unknown,
  actor: Actor,
) {
  return (yield* prepare(input, actor)).impact;
});

/** Caller supplies a fresh verified actor and serialises the decision with
 * source and evidence updates. Persist the full receipt with the Change. */
export const decideAmendment = Effect.fn("change.decideAmendment")(function* (
  input: unknown,
  actor: Actor,
  decision: unknown,
) {
  const { review, reason } = yield* Schema.decodeUnknownEffect(Decision)(
    decision,
    strict,
  ).pipe(Effect.mapError(invalid));
  const { change, proposal, impact, context, reviewer, bytes } = yield* prepare(
    input,
    actor,
  );
  if (review !== impact.review)
    return yield* PlanError.make({ phase: "changed" });
  const next = yield* adoptProposal(change, proposal, {
    previousDigest: impact.prior.proposalDigest,
    adoptedBy: reviewer,
    reason,
  }).pipe(Effect.mapError(invalid));
  return {
    change: next,
    receipt: {
      ...impact,
      reviewed: context,
      proposalBytes: bytes,
      decidedAt: yield* Clock.currentTimeMillis,
      issuer: actor.issuer,
      audience: actor.audience,
      scope: change.scope,
      adoptedBy: actor.principal,
      reason,
    },
  };
});
