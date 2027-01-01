export { ReleaseError } from "./errors.ts";
export {
  Evidence,
  EvidenceId,
  Generation,
  initialState,
  Key,
  Principal,
  Promote,
  Receipt,
  Registration,
  ReleaseCommand,
  ReleaseRecord,
  Report,
  Rollback,
  State,
  Switch,
  SwitchTime,
  Ticket,
} from "./schemas.ts";
export {
  ReleaseChecks,
  decideRelease,
  describeSwitch,
  isCurrentWithEvidence,
  previousRelease,
  promotionOffer,
  requireCurrentGeneration,
  sameReceipt,
  type ReleaseActor,
} from "./service.ts";
export {
  OutcomeAssessment,
  OutcomeContext,
  OutcomeEvidenceError,
  OutcomeObservation,
  RecordedOutcomeAcceptance,
  assessOutcome,
} from "./internal/outcome-evidence.ts";
