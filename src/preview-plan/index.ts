export { PlanError } from "./errors.ts";
export { OutcomeGoal } from "./internal/outcome-goal.ts";
export {
  Plan,
  Build,
  Hosted,
  WorkerName,
  BuildReceipt,
  CloudReceipt,
  Proposal,
  PreviewReceipt,
  ServiceRoot,
  Revision,
  RepositoryPath,
  EntryIdentity,
  GitRef,
} from "./schemas.ts";
export { Snapshots, plan, staticInputs, type Snapshot } from "./service.ts";
export {
  Change,
  ChangeScope,
  ProposalRevision,
  CandidateId,
  ChangeActorId,
  SourceAlias,
  CandidateInput,
  CandidateEvidence,
  CandidateSelection,
  CandidatePin,
  SourceObservation,
  ChangeError,
  startChange,
  currentProposal,
  addCandidate,
  currentCandidatePin,
  refreshCandidate,
  recordCandidateEvidence,
  selectCandidate,
  currentSelection,
} from "./internal/change.ts";
export {
  DetectedPlan,
  ManagedCatalog,
  ManagedChoices,
  ManagedRecipe,
  ManagedReportPath,
  planManaged,
} from "./internal/managed.ts";
