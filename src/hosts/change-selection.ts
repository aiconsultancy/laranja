import { Effect, Schema } from "effect";

import {
  CandidateId,
  CandidateInput,
  CandidateSelection,
  CandidateEvidence,
  type CandidatePin,
  type Change,
  recordCandidateEvidence,
  selectCandidate,
} from "../preview-plan/index.ts";

const { contributor, specification, root } = CandidateInput.fields;
export const Alternative = Schema.Struct({
  candidateId: CandidateId,
  contributor,
  specification,
  root,
});
export const SelectAction = Schema.Tuple([
  Schema.Literal("select"),
  CandidateId,
  CandidateSelection.fields.selectedBy,
  CandidateSelection.fields.reason,
  CandidateEvidence.fields.detail,
  Schema.NonEmptyString,
]);

export const recordChoice = Effect.fn("change.recordChoice")(function* (
  current: typeof Change.Type,
  pin: typeof CandidatePin.Type,
  action: typeof SelectAction.Type,
) {
  const reviewed = yield* recordCandidateEvidence(current, {
    pin,
    kind: "outcome",
    detail: action[4],
    artifactDigest: null,
  });
  const change = yield* selectCandidate(reviewed, {
    pin,
    selectedBy: action[2],
    reason: action[3],
  });
  return change;
});
