import { Schema } from "effect";

import proposal from "../examples/change.json" with { type: "json" };
import { Comparison } from "../src/hosts/hosted-change.ts";

const scope = { organizationId: "studio", projectId: "welcome" };
const proposalDigest = "c".repeat(64);
export const candidate = {
  candidateId: "guide",
  contributor: "example-contributor",
  specification: "Add a guide to the welcome screen",
  root: ".",
  base: "a".repeat(40),
  revision: "b".repeat(40),
  source: {
    scope,
    provider: "github",
    connectionId: "fixture-installation",
    repositoryId: "fixture-repository",
    ref: "refs/heads/guide",
  },
  generation: 1,
  available: true,
};
export const comparison = Schema.decodeUnknownSync(Comparison)({
  scope,
  proposal,
  proposalDigest,
  sequence: 1,
  review: "d".repeat(64),
  reportedBy: "user:reporter",
  candidates: [
    {
      pin: {
        candidateId: candidate.candidateId,
        contributor: candidate.contributor,
        specification: candidate.specification,
        root: candidate.root,
        base: candidate.base,
        revision: candidate.revision,
        source: candidate.source,
        generation: candidate.generation,
        scope,
        changeId: proposal.changeId,
        version: proposal.version,
        proposalDigest,
      },
      available: true,
      approval: null,
      approvalStatus: "missing",
      blockers: ["approval-missing"],
      nextActions: ["approve"],
    },
  ],
  selection: null,
});
export const decision = {
  changeId: comparison.proposal.changeId,
  candidateId: comparison.candidates[0].pin.candidateId,
  expected: comparison.sequence,
  review: comparison.review,
  reason: "Verified the guide on the preview.",
};
