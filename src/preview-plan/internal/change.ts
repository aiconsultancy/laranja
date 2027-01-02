import { Effect, Schema } from "effect";

import {
  GitRef,
  PreviewReceipt,
  Proposal,
  Revision,
  ServiceRoot,
} from "../schemas.ts";

const identifier = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
);
const note = Schema.NonEmptyString.check(
  Schema.isPattern(/\S/),
  Schema.isMaxLength(4096),
);
const { proposalDigest, artifactDigest } = PreviewReceipt.fields;

export const ChangeScope = Schema.Struct({
  organizationId: identifier.pipe(Schema.brand("OrganizationId")),
  projectId: identifier.pipe(Schema.brand("ProjectId")),
});
export const ProposalRevision = Schema.Struct({
  proposal: Proposal,
  proposalDigest,
});
export const CandidateId = identifier.pipe(Schema.brand("CandidateId"));
export const ChangeActorId = identifier.pipe(Schema.brand("ChangeActorId"));

export const SourceAlias = Schema.Struct({
  scope: ChangeScope,
  provider: Schema.Literals(["artifacts", "github", "local-git"]),
  connectionId: identifier.pipe(Schema.brand("SourceConnectionId")),
  repositoryId: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]{0,255}$/),
  ).pipe(Schema.brand("SourceRepositoryId")),
  ref: GitRef,
});
const LegacyImportAlias = Schema.Struct({
  scope: ChangeScope,
  sourceId: Schema.String.check(Schema.isPattern(/^github-[a-f0-9]{24}$/)).pipe(
    Schema.brand("LegacyImportId"),
  ),
  root: ServiceRoot,
});
export const CandidateInput = Schema.Struct({
  candidateId: CandidateId,
  contributor: ChangeActorId,
  specification: note,
  root: ServiceRoot,
  base: Revision,
  revision: Revision,
  source: Schema.NullOr(SourceAlias),
});

const CandidateGeneration = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("CandidateGeneration"));
const ChangeCandidate = Schema.Struct({
  ...CandidateInput.fields,
  generation: CandidateGeneration,
  available: Schema.Boolean,
});
export const CandidatePin = Schema.Struct({
  ...CandidateInput.fields,
  scope: ChangeScope,
  changeId: Proposal.fields.changeId,
  version: Proposal.fields.version,
  proposalDigest,
  generation: CandidateGeneration,
});
type CandidatePin = typeof CandidatePin.Type;
export const CandidateEvidence = Schema.Struct({
  pin: CandidatePin,
  kind: Schema.Literals(["technical", "outcome"]),
  detail: note,
  artifactDigest: Schema.NullOr(artifactDigest),
});
export const CandidateSelection = Schema.Struct({
  pin: CandidatePin,
  selectedBy: ChangeActorId,
  reason: note,
});
const ProposalAdoption = Schema.Struct({
  previousDigest: proposalDigest,
  adoptedBy: ChangeActorId,
  reason: note,
});
const ProposalHistory = Schema.Struct({
  ...ProposalRevision.fields,
  adoption: Schema.optionalKey(ProposalAdoption),
});

const sameScope = Schema.toEquivalence(ChangeScope);
const samePin = Schema.toEquivalence(CandidatePin);
const sameSource = Schema.toEquivalence(SourceAlias);
const sameSelection = Schema.toEquivalence(CandidateSelection);

export const Change = Schema.Struct({
  scope: ChangeScope,
  changeId: Proposal.fields.changeId,
  proposals: Schema.NonEmptyArray(ProposalHistory),
  legacyImports: Schema.Array(LegacyImportAlias),
  candidates: Schema.Array(ChangeCandidate),
  evidence: Schema.Array(CandidateEvidence),
  selections: Schema.Array(CandidateSelection),
}).check(
  Schema.makeFilter(({ scope, legacyImports }) => {
    const ids = new Set<typeof LegacyImportAlias.Type.sourceId>();
    for (const alias of legacyImports) {
      if (!sameScope(scope, alias.scope) || ids.has(alias.sourceId))
        return false;
      ids.add(alias.sourceId);
    }
    return true;
  }),
  Schema.makeFilter(
    ({ scope, changeId, proposals, candidates, evidence, selections }) => {
      const ids = new Set<typeof CandidateId.Type>();
      for (const candidate of candidates) {
        if (
          ids.has(candidate.candidateId) ||
          (candidate.source && !sameScope(scope, candidate.source.scope)) ||
          (!candidate.source && !candidate.available)
        )
          return false;
        ids.add(candidate.candidateId);
      }
      let previous: typeof ProposalHistory.Type | undefined;
      for (const entry of proposals) {
        if (
          entry.proposal.changeId !== changeId ||
          (previous
            ? entry.proposal.version <= previous.proposal.version ||
              entry.proposalDigest === previous.proposalDigest ||
              entry.adoption?.previousDigest !== previous.proposalDigest
            : entry.adoption !== undefined)
        )
          return false;
        previous = entry;
      }
      return [...evidence, ...selections].every(
        ({ pin }) =>
          sameScope(scope, pin.scope) &&
          pin.changeId === changeId &&
          ids.has(pin.candidateId) &&
          proposals.some(
            ({ proposal, proposalDigest }) =>
              proposal.version === pin.version &&
              proposalDigest === pin.proposalDigest,
          ),
      );
    },
  ),
);
type Change = typeof Change.Type;

export class ChangeError extends Schema.TaggedError<ChangeError>()(
  "ChangeError",
  {
    reason: Schema.Literals([
      "scope",
      "candidate",
      "source",
      "stale",
      "generation",
    ]),
  },
) {}

export function startChange(
  scope: typeof ChangeScope.Type,
  proposal: typeof ProposalRevision.Type,
): Change {
  return Change.make({
    scope,
    changeId: proposal.proposal.changeId,
    proposals: [proposal],
    legacyImports: [],
    candidates: [],
    evidence: [],
    selections: [],
  });
}

export function currentProposal(change: Change) {
  return change.proposals.at(-1) ?? change.proposals[0];
}

export const addCandidate = Effect.fn("change.addCandidate")(function* (
  change: Change,
  input: typeof CandidateInput.Type,
) {
  if (input.source && !sameScope(change.scope, input.source.scope))
    return yield* ChangeError.make({ reason: "scope" });
  if (
    change.candidates.some(
      ({ candidateId }) => candidateId === input.candidateId,
    )
  )
    return yield* ChangeError.make({ reason: "candidate" });
  return {
    ...change,
    candidates: [
      ...change.candidates,
      { ...input, generation: CandidateGeneration.make(0), available: true },
    ],
  } satisfies Change;
});

export function currentCandidatePin(
  change: Change,
  candidateId: typeof CandidateId.Type,
) {
  const candidate = change.candidates.find(
    (entry) => entry.candidateId === candidateId,
  );
  if (!candidate) return null;
  const { proposal, proposalDigest } = currentProposal(change);
  const { available: _available, ...candidatePin } = candidate;
  return CandidatePin.make({
    ...candidatePin,
    scope: change.scope,
    changeId: change.changeId,
    version: proposal.version,
    proposalDigest,
  });
}

function pinIsCurrent(change: Change, pin: CandidatePin) {
  const current = currentCandidatePin(change, pin.candidateId);
  return current !== null && samePin(current, pin);
}

function canReview(change: Change, pin: CandidatePin) {
  return (
    pinIsCurrent(change, pin) &&
    change.candidates.some(
      (candidate) =>
        candidate.candidateId === pin.candidateId && candidate.available,
    )
  );
}

export const SourceObservation = Schema.Struct({
  pin: CandidatePin,
  source: SourceAlias,
  revision: Schema.NullOr(Revision),
});

/**
 * Serialise the connected-source read and this transition per candidate.
 * Event payloads only trigger a read. Use null for verified ref absence.
 */
export const refreshCandidate = Effect.fn("change.refreshCandidate")(function* (
  change: Change,
  observation: typeof SourceObservation.Type,
) {
  const { pin, source, revision } = observation;
  if (!pinIsCurrent(change, pin))
    return yield* ChangeError.make({ reason: "stale" });
  const candidate = change.candidates.find(
    (entry) => entry.candidateId === pin.candidateId,
  );
  if (!candidate?.source || !sameSource(candidate.source, source))
    return yield* ChangeError.make({ reason: "source" });
  const available = revision !== null;
  if (
    available === candidate.available &&
    (revision === null || revision === candidate.revision)
  )
    return change;
  if (candidate.generation === Number.MAX_SAFE_INTEGER)
    return yield* ChangeError.make({ reason: "generation" });
  const updated = {
    ...candidate,
    available,
    revision: revision ?? candidate.revision,
    generation: CandidateGeneration.make(candidate.generation + 1),
  };
  return {
    ...change,
    candidates: change.candidates.map((entry) =>
      entry.candidateId === pin.candidateId ? updated : entry,
    ),
  } satisfies Change;
});

export const recordCandidateEvidence = Effect.fn(
  "change.recordCandidateEvidence",
)(function* (change: Change, evidence: typeof CandidateEvidence.Type) {
  if (!canReview(change, evidence.pin))
    return yield* ChangeError.make({ reason: "stale" });
  return {
    ...change,
    evidence: [...change.evidence, evidence],
  } satisfies Change;
});

/** The caller verifies selection authority. This decision grants no release capability. */
export const selectCandidate = Effect.fn("change.selectCandidate")(function* (
  change: Change,
  selection: typeof CandidateSelection.Type,
) {
  if (!canReview(change, selection.pin))
    return yield* ChangeError.make({ reason: "stale" });
  const previous = change.selections.at(-1);
  if (previous && sameSelection(previous, selection)) return change;
  return {
    ...change,
    selections: [...change.selections, selection],
  } satisfies Change;
});

export function currentSelection(change: Change) {
  const selection = change.selections.at(-1);
  return selection && canReview(change, selection.pin) ? selection : null;
}
