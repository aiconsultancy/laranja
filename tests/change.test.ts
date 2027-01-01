import { expect, test } from "bun:test";
import { createHash } from "node:crypto";

import { type Brand, Effect, Schema } from "effect";

import {
  CandidateEvidence,
  CandidateInput,
  CandidatePin,
  Change,
  ChangeActorId,
  ChangeScope,
  LegacyImportAlias,
  ProposalRevision,
  SourceAlias,
  PreviewReceipt,
  addCandidate,
  adoptProposal,
  startChange,
  currentCandidateEvidence,
  currentCandidatePin,
  currentProposal,
  currentSelection,
  linkLegacyImport,
  recordCandidateEvidence,
  refreshCandidate,
  selectCandidate,
} from "../src/preview-plan/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type ChangeContract = [
  Has<"OrganizationId", typeof ChangeScope.Type.organizationId>,
  Has<"ProjectId", typeof ChangeScope.Type.projectId>,
  Has<"ChangeId", typeof Change.Type.changeId>,
  Has<"ProposalVersion", typeof CandidatePin.Type.version>,
  Has<"ProposalDigest", typeof CandidatePin.Type.proposalDigest>,
  Has<"CandidateId", Parameters<typeof currentCandidatePin>[1]>,
  Has<"CandidateGeneration", typeof CandidatePin.Type.generation>,
  Has<"Revision", typeof CandidatePin.Type.revision>,
  Has<"Revision", typeof CandidateInput.Type.base>,
  Has<"ServiceRoot", typeof CandidatePin.Type.root>,
  Has<"ChangeActorId", typeof CandidateInput.Type.contributor>,
  Has<"SourceConnectionId", typeof SourceAlias.Type.connectionId>,
  Has<"SourceRepositoryId", typeof SourceAlias.Type.repositoryId>,
  Has<"GitRef", typeof SourceAlias.Type.ref>,
  Has<"LegacyImportId", typeof LegacyImportAlias.Type.sourceId>,
  Has<
    "ArtifactDigest",
    NonNullable<typeof CandidateEvidence.Type.artifactDigest>
  >,
];

const scope = Schema.decodeSync(ChangeScope)({
  organizationId: "studio",
  projectId: "website",
});
const otherScope = ChangeScope.make({
  ...scope,
  projectId: ChangeScope.fields.projectId.make("other-website"),
});
const actor = ChangeActorId.make("reviewer");
const proposal = (version: number, outcome: string) => {
  const agreement: typeof ProposalRevision.Encoded.proposal = {
    changeId: "welcome",
    version,
    owner: "owner",
    intent: "Improve the welcome page",
    outcome,
    constraints: ["Preserve the link"],
    examples: ["Open the welcome page"],
    evidence: ["Inspect the welcome page"],
  };
  return Schema.decodeSync(ProposalRevision)({
    proposal: agreement,
    proposalDigest: createHash("sha256")
      .update(JSON.stringify(agreement))
      .digest("hex"),
  });
};
const alternative = Schema.decodeSync(CandidateInput)({
  candidateId: "standard",
  contributor: "contributor",
  specification: "Show the welcome message beside the link",
  root: "services/welcome",
  base: "0".repeat(40),
  revision: "a".repeat(40),
  source: {
    scope,
    provider: "artifacts",
    connectionId: "account-a",
    repositoryId: "fork-a",
    ref: "HEAD",
  },
});
const pinOf = (change: typeof Change.Type, input = alternative) => {
  const pin = currentCandidatePin(change, input.candidateId);
  if (!pin) throw new Error("Missing candidate in test");
  return pin;
};
const selectionOf = (change: typeof Change.Type) => ({
  pin: pinOf(change),
  selectedBy: actor,
  reason: "Visitors can find the link beside the message.",
});

test("scoped Change and alternatives round-trip with the exact proposal and candidate selection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const firstProposal = proposal(1, "Visitors see the welcome message");
      const draft = startChange(scope, firstProposal);
      const first = yield* addCandidate(draft, alternative);
      const second = CandidateInput.make({
        ...alternative,
        candidateId: CandidateInput.fields.candidateId.make("compact"),
        specification: "Place the message below the link",
        source: null,
      });
      const compared = yield* addCandidate(first, second);
      const selection = selectionOf(compared);
      const evaluated = yield* recordCandidateEvidence(compared, {
        pin: selection.pin,
        kind: "outcome",
        detail: "The visitor found and used the link.",
        artifactDigest: null,
      });
      const selected = yield* selectCandidate(evaluated, selection);
      const encoded = yield* Schema.encodeEffect(Change)(selected);
      expect(yield* Schema.decodeEffect(Change)(encoded)).toEqual(selected);
      expect(selected.changeId).toBe(firstProposal.proposal.changeId);
      expect(currentProposal(selected)).toEqual(firstProposal);
      expect(selected.candidates.map((entry) => entry.candidateId)).toEqual([
        alternative.candidateId,
        second.candidateId,
      ]);
      expect(currentSelection(selected)).toEqual(selection);
      expect(currentCandidateEvidence(selected)).toHaveLength(1);
      expect(yield* selectCandidate(selected, selection)).toBe(selected);

      const other = yield* addCandidate(
        startChange(otherScope, firstProposal),
        { ...alternative, source: null },
      );
      expect(
        (yield* Effect.flip(selectCandidate(other, selection))).reason,
      ).toBe("stale");
      expect(
        (yield* Effect.flip(
          addCandidate(startChange(otherScope, firstProposal), alternative),
        )).reason,
      ).toBe("scope");
      expect(
        (yield* Effect.flip(addCandidate(selected, alternative))).reason,
      ).toBe("candidate");
      expect(() =>
        Schema.decodeSync(Change)({ ...encoded, scope: otherScope }),
      ).toThrow();
      expect(() =>
        Schema.decodeSync(CandidateInput)({
          ...alternative,
          root: "../escape",
        }),
      ).toThrow();
      expect(() =>
        Schema.decodeSync(ChangeScope)({
          organizationId: "",
          projectId: "website",
        }),
      ).toThrow();
    }),
  ));

test("a proposal amendment invalidates prior evidence and selection without changing the Change ID", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const firstProposal = proposal(1, "Visitors see the welcome message");
      const draft = yield* addCandidate(
        startChange(scope, firstProposal),
        alternative,
      );
      const selection = selectionOf(draft);
      const evaluated = yield* recordCandidateEvidence(draft, {
        pin: selection.pin,
        kind: "technical",
        detail: "Verified the committed page.",
        artifactDigest: PreviewReceipt.fields.artifactDigest.make(
          "b".repeat(64),
        ),
      });
      const selected = yield* selectCandidate(evaluated, selection);
      const adoption = {
        previousDigest: firstProposal.proposalDigest,
        adoptedBy: actor,
        reason: "Add an explicit localisation outcome.",
      };
      const replacement = proposal(
        2,
        "Visitors see a localised welcome message",
      );
      const amended = yield* adoptProposal(selected, replacement, adoption);
      expect(amended.changeId).toBe(firstProposal.proposal.changeId);
      expect(amended.proposals).toEqual([
        firstProposal,
        { ...replacement, adoption },
      ]);
      const stored = yield* Schema.encodeEffect(Change)(amended);
      expect(yield* Schema.decodeEffect(Change)(stored)).toEqual(amended);
      const [original, adopted] = stored.proposals;
      for (const broken of [
        {
          ...adopted,
          adoption: { ...adoption, previousDigest: "0".repeat(64) },
        },
        replacement,
        { ...adopted, proposal: original.proposal },
      ])
        expect(
          Schema.decodeUnknownOption(Change)({
            ...stored,
            proposals: [original, broken],
          })._tag,
        ).toBe("None");
      expect(amended.evidence).toHaveLength(1);
      expect(amended.selections).toEqual([selection]);
      expect(currentCandidateEvidence(amended)).toEqual([]);
      expect(currentSelection(amended)).toBe(null);
      expect(
        (yield* Effect.flip(selectCandidate(amended, selection))).reason,
      ).toBe("stale");
      expect(
        (yield* Effect.flip(
          adoptProposal(amended, proposal(3, "New outcome"), adoption),
        )).reason,
      ).toBe("stale");

      const reusedVersion = proposal(
        1,
        "Different acceptance on the same version",
      );
      expect(
        (yield* Effect.flip(adoptProposal(selected, reusedVersion, adoption)))
          .reason,
      ).toBe("proposal");
      const edited = yield* addCandidate(
        startChange(scope, reusedVersion),
        alternative,
      );
      expect(
        (yield* Effect.flip(selectCandidate(edited, selection))).reason,
      ).toBe("stale");
    }),
  ));

test("refresh compares the connected fork and rejects stale observations and replayed selection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { source } = alternative;
      if (!source) throw new Error("Missing source in test");
      const firstProposal = proposal(1, "Visitors see the welcome message");
      const initial = yield* addCandidate(
        startChange(scope, firstProposal),
        alternative,
      );
      const selection = selectionOf(initial);
      const selected = yield* selectCandidate(initial, selection);
      const unchanged = {
        pin: selection.pin,
        source,
        revision: alternative.revision,
      };
      expect(yield* refreshCandidate(selected, unchanged)).toBe(selected);

      const differentFork = SourceAlias.make({
        ...source,
        repositoryId: SourceAlias.fields.repositoryId.make("different-fork"),
      });
      const replacementCandidate = yield* addCandidate(
        startChange(scope, firstProposal),
        {
          ...alternative,
          source: differentFork,
        },
      );
      expect(
        (yield* Effect.flip(selectCandidate(replacementCandidate, selection)))
          .reason,
      ).toBe("stale");
      expect(
        (yield* Effect.flip(
          refreshCandidate(selected, {
            ...unchanged,
            source: differentFork,
          }),
        )).reason,
      ).toBe("source");

      const currentHead = CandidateInput.fields.revision.make("c".repeat(40));
      const moved = yield* refreshCandidate(selected, {
        ...unchanged,
        revision: currentHead,
      });
      expect(currentSelection(moved)).toBe(null);
      expect(
        (yield* Effect.flip(refreshCandidate(moved, unchanged))).reason,
      ).toBe("stale");
      const refreshedPin = pinOf(moved);
      const duplicate = yield* refreshCandidate(moved, {
        pin: refreshedPin,
        source,
        revision: currentHead,
      });
      expect(duplicate).toBe(moved);
      const absent = yield* refreshCandidate(duplicate, {
        pin: refreshedPin,
        source,
        revision: null,
      });
      expect(
        (yield* Effect.flip(selectCandidate(absent, selectionOf(absent))))
          .reason,
      ).toBe("stale");

      const back = yield* refreshCandidate(absent, {
        pin: pinOf(absent),
        source,
        revision: alternative.revision,
      });
      expect(pinOf(back).revision).toBe(selection.pin.revision);
      expect(
        (yield* Effect.flip(selectCandidate(back, selection))).reason,
      ).toBe("stale");
      expect(currentSelection(back)).toBe(null);
      expect(back.selections).toEqual([selection]);
    }),
  ));

test("legacy public-import IDs are aliases within the recorded scope", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const draft = startChange(
        scope,
        proposal(1, "Visitors see the welcome message"),
      );
      const alias = yield* Schema.decodeEffect(LegacyImportAlias)({
        scope,
        sourceId: "github-" + "0".repeat(24),
        root: "services/welcome",
      });
      const linked = yield* linkLegacyImport(draft, alias);
      expect(linked.legacyImports).toEqual([alias]);
      expect(yield* linkLegacyImport(linked, alias)).toBe(linked);
      expect(
        (yield* Effect.flip(
          linkLegacyImport(linked, {
            ...alias,
            root: LegacyImportAlias.fields.root.make("."),
          }),
        )).reason,
      ).toBe("legacy-import");
      expect(
        (yield* Effect.flip(
          linkLegacyImport(draft, { ...alias, scope: otherScope }),
        )).reason,
      ).toBe("scope");
      expect(linked.changeId).toBe(draft.changeId);
      expect(linked.candidates).toEqual([]);
      expect(currentSelection(linked)).toBe(null);
    }),
  ));
