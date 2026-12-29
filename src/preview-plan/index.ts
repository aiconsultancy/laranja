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
  ProposalAdoption,
  CandidateId,
  ChangeActorId,
  SourceAlias,
  LegacyImportAlias,
  linkLegacyImport,
  CandidateInput,
  CandidateEvidence,
  CandidateSelection,
  CandidatePin,
  SourceObservation,
  ChangeError,
  startChange,
  currentProposal,
  adoptProposal,
  addCandidate,
  currentCandidatePin,
  refreshCandidate,
  recordCandidateEvidence,
  currentCandidateEvidence,
  selectCandidate,
  currentSelection,
} from "./internal/change.ts";
export {
  Inputs as InputRegistration,
  planInputs,
  validRegistration,
} from "./internal/inputs.ts";
export {
  DetectedPlan,
  ManagedCatalog,
  ManagedChoices,
  ManagedRecipe,
  ManagedReportPath,
  managedSelection,
  planManaged,
} from "./internal/managed.ts";
