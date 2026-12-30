import { Schema, Struct } from "effect";

import {
  CandidatePin,
  ChangeScope,
  Revision,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Policy, Principal } from "./access.ts";
import {
  ChangeSequence,
  ChangeStreamId,
  Comparison,
  DecisionEvent,
  DecisionRecord,
} from "./hosted-change.ts";
import {
  ConfigApplyInput,
  ConfigPlanInput,
  ProjectConfig,
} from "./project-config.ts";

const path = Schema.Literal("laranja.yaml");
const yaml = Schema.String.check(
  Schema.isMaxLength(65536),
  Schema.makeFilter(
    (s) => !/\p{Cs}/u.test(s) && new TextEncoder().encode(s).length <= 65536,
  ),
);

const values = ProjectConfig.mapFields(Struct.omit(["canEdit"]));
// The host advances this durable counter for every protected ref move,
// including rewinds and moves without enough evidence for a decision.
const refGeneration = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("GitSettingsRefGeneration"));

// A whole-file patch against a pinned parent. Never expose a gateway apply command.
export const SettingsPatch = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  parentGeneration: refGeneration,
  acceptedHead: Schema.NullOr(Revision),
  afterRejection: Schema.NullOr(Revision),
  path,
  yaml,
  author: Principal,
  current: values,
  next: ConfigPlanInput,
  digest: ConfigApplyInput.fields.digest,
});
const locks = Schema.Struct({
  guidance: Schema.Boolean,
  warningHours: Schema.Boolean,
});
// Only bind a single-parent move from the previous protected tip after a
// complete tree comparison shows that only the regular settings file changed.
export const GitSettingsObservation = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  head: Revision,
  refGeneration,
  path,
  mode: Schema.Literal("100644"),
  yaml,
  streamId: ChangeStreamId,
  sequenceAtMove: ChangeSequence,
  // The sequence identifies the complete event in the comparison retained
  // at this move. Every refresh must preserve that exact decision prefix.
  proposal: SettingsPatch,
  pin: CandidatePin,
  approvalSequence: Schema.NullOr(ChangeSequence),
});
const incoming = Schema.Struct({
  ...GitSettingsObservation.fields,
  approvalSequence: ChangeSequence,
  review: Comparison.check(
    Schema.makeFilter(
      ({ streamId, history }) =>
        streamId !== undefined && history !== undefined,
    ),
  ),
});

// Retain the immutable Change comparison and field locks from acceptance.
// Never refresh this evidence from a branch that can be deleted or reused.
export const GitSettingsReceipt = Schema.Struct({
  ...incoming.fields,
  version: Schema.Literal(1),
  lockedAtAcceptance: locks,
});

// Only the trusted host supplies the owner, effective values at base, current
// protected ref and independently verified approval. Never parse these from Git.
export const GitSettingsSnapshot = Schema.Struct({
  owner: Schema.Literal("git"),
  policy: Policy,
  source: SourceAlias,
  base: Revision,
  prior: values,
  locked: locks,
  head: Revision,
  refGeneration,
  // One SHA per closed generation, including undecidable and overtaken moves.
  settled: Schema.Array(Revision),
  acceptedHead: Schema.NullOr(Revision),
  accepted: Schema.NullOr(GitSettingsReceipt),
  rejected: Schema.Array(Revision),
  incoming: Schema.optionalKey(incoming),
}).check(
  Schema.makeFilter(
    ({ refGeneration, head, base }) => refGeneration > 0 || head === base,
  ),
);

type Snapshot = typeof GitSettingsSnapshot.Type;
const sameScope = Schema.toEquivalence(ChangeScope);
export function settingsScopesMatch({ policy, source, prior }: Snapshot) {
  return (
    policy.changeScope !== undefined &&
    sameScope(policy.changeScope, source.scope) &&
    sameScope(prior.scope, source.scope)
  );
}

type History = Pick<Snapshot, (typeof historyV1)[number]>;

export function pendingSettingsMove(
  snapshot: History,
  tip: typeof incoming.Type,
) {
  return (
    tip.head === snapshot.head &&
    tip.head !== tip.base &&
    tip.refGeneration === snapshot.refGeneration &&
    tip.refGeneration === snapshot.settled.length + 1 &&
    tip.base === (snapshot.settled.at(-1) ?? snapshot.base) &&
    !snapshot.settled.includes(tip.head) &&
    !snapshot.rejected.includes(tip.head)
  );
}

type Tip = typeof incoming.Type;
type Row = Tip["review"]["candidates"][number];
const samePin = Schema.toEquivalence(CandidatePin);
const sameDecision = Schema.toEquivalence(DecisionRecord);

// A report can cover several source generations. Between reports the
// whole pin and availability must stay fixed, even on a policy refresh.
export function followsSource(
  prior: Pick<Row, "pin" | "available">,
  row: Pick<Row, "pin" | "available">,
  reported: boolean,
) {
  const { generation, revision } = row.pin;
  if (generation === prior.pin.generation)
    return row.available === prior.available && samePin(row.pin, prior.pin);
  return (
    reported &&
    generation > prior.pin.generation &&
    samePin(row.pin, { ...prior.pin, generation, revision })
  );
}

type Event = typeof DecisionEvent.Type;
type Sequence = typeof ChangeSequence.Type;
type Review = Tip["review"];

function approvedSource(row: Row, event: Event) {
  const { revision, generation } = event;
  return { pin: { ...row.pin, revision, generation }, available: true };
}

function matchesApproval(
  row: Row,
  event: Event | undefined,
  lastReport: Sequence,
) {
  if (!event) return row.approval === null && row.approvalStatus === "missing";
  if (
    !row.approval ||
    !sameDecision(row.approval, event) ||
    !followsSource(approvedSource(row, event), row, lastReport > event.sequence)
  )
    return false;
  return row.pin.generation === event.generation
    ? row.approvalStatus === "current" || row.approvalStatus === "revoked"
    : row.approvalStatus === "stale";
}

function followsEvent(
  review: Review,
  event: Event,
  prior: Event | undefined,
  lastReport: Sequence,
) {
  const row = review.candidates.find(
    (c) => c.pin.candidateId === event.candidateId,
  );
  return (
    !!row &&
    row.pin.base !== event.revision &&
    (!prior ||
      followsSource(
        approvedSource(row, prior),
        approvedSource(row, event),
        lastReport > prior.sequence,
      ))
  );
}

function matchesRows(
  review: Review,
  latest: ReadonlyMap<Event["candidateId"], Event>,
  lastReport: Sequence,
) {
  const seen = new Set<Event["candidateId"]>();
  for (const row of review.candidates) {
    const id = row.pin.candidateId;
    if (seen.has(id) || !matchesApproval(row, latest.get(id), lastReport))
      return false;
    seen.add(id);
  }
  return true;
}

// Sequence one is the initial source report. Settings journals contain
// only approvals, with gaps for later source reports.
function approvalHistory({ review, pin }: Tip) {
  if (review.selection !== null || !review.history) return;
  let lastReport = ChangeSequence.make(1);
  let sequence = lastReport;
  let reporter: Review["reportedBy"] | undefined;
  const latest = new Map<Event["candidateId"], Event>();
  for (const event of review.history) {
    if (
      event.action !== "approve" ||
      event.sequence <= sequence ||
      event.sequence > review.sequence
    )
      return;
    if (event.sequence - sequence > 1)
      lastReport = ChangeSequence.make(event.sequence - 1);
    else if (reporter && event.reportedBy !== reporter) return;
    reporter = event.reportedBy;
    if (!followsEvent(review, event, latest.get(event.candidateId), lastReport))
      return;
    latest.set(event.candidateId, event);
    sequence = event.sequence;
  }
  if (sequence < review.sequence) lastReport = review.sequence;
  else if (reporter !== review.reportedBy) return;
  if (!matchesRows(review, latest, lastReport)) return;
  const event = latest.get(pin.candidateId);
  return event && { event, lastReport };
}

export function approvalAtMove(tip: Tip) {
  const { pin, review, approvalSequence, sequenceAtMove } = tip;
  const row = review.candidates.find(
    (c) => c.pin.candidateId === pin.candidateId,
  );
  const history = approvalHistory(tip);
  if (!row || !history) return;
  const { event, lastReport } = history;
  if (
    event.sequence === approvalSequence &&
    event.sequence <= sequenceAtMove &&
    sequenceAtMove <= review.sequence &&
    event.generation === pin.generation &&
    event.revision === pin.revision &&
    followsSource({ pin, available: true }, row, lastReport > sequenceAtMove)
  )
    return { by: event.by, current: row.approvalStatus === "current" };
  return undefined;
}

// Within one interval, the prior report identifies the exact reporter
// and every available source until the next report ends the interval.
function approvesPrior(prior: Review, event: Event, offset: number) {
  const row = prior.candidates.find(
    (c) => c.pin.candidateId === event.candidateId,
  );
  return (
    event.sequence - prior.sequence === offset + 1 &&
    event.reportedBy === prior.reportedBy &&
    row?.available === true &&
    event.generation === row.pin.generation &&
    event.revision === row.pin.revision
  );
}

function followsComparison(
  prior: Review,
  next: Review,
  events: readonly Event[],
) {
  const reports = next.sequence - prior.sequence - events.length;
  if (reports !== 0 && reports !== 1) return false;
  if (!events.every((event, i) => approvesPrior(prior, event, i))) return false;
  if (reports === 0 && prior.reportedBy !== next.reportedBy) return false;
  let changed = false;
  for (const [index, row] of next.candidates.entries()) {
    const previous = prior.candidates[index];
    if (!previous || !followsSource(previous, row, reports === 1)) return false;
    changed ||= row.pin.generation > previous.pin.generation;
  }
  return changed === (reports === 1);
}

const sameProposal = Schema.toEquivalence(Comparison.fields.proposal);
const sameEvents = Schema.toEquivalence(Schema.Array(DecisionEvent));
function continuesInterval(tip: Tip, next: Review) {
  const prior = tip.review;
  const { history } = next;
  if (
    !prior.history ||
    !history ||
    prior.streamId !== tip.streamId ||
    next.streamId !== tip.streamId ||
    !sameScope(prior.scope, next.scope) ||
    !sameProposal(prior.proposal, next.proposal) ||
    prior.proposalDigest !== next.proposalDigest ||
    prior.candidates.length !== next.candidates.length ||
    (next.sequence === prior.sequence && next.review !== prior.review) ||
    !sameEvents(prior.history, history.slice(0, prior.history.length))
  )
    return false;
  return (
    followsComparison(prior, next, history.slice(prior.history.length)) &&
    approvalAtMove({ ...tip, review: next }) !== undefined
  );
}

// Only authenticated intermediate source reports can explain a gap
// between approvals. Never infer them from the final generation jump.
export function continuesSettingsReview(
  tip: Tip,
  next: Review,
  reports: readonly Review[] = [],
) {
  if (!approvalAtMove(tip)) return false;
  let current = tip;
  for (const review of reports) {
    if (
      review.sequence <= current.review.sequence ||
      review.sequence >= next.sequence ||
      review.history?.at(-1)?.sequence === review.sequence ||
      !continuesInterval(current, review)
    )
      return false;
    current = { ...tip, review };
  }
  return continuesInterval(current, next);
}

type Settlements = ReadonlyMap<typeof Revision.Type, number>;

function orderedRejections(
  { rejected, accepted }: History,
  first: Settlements,
) {
  let previous = -1;
  let beforeReceipt: Snapshot["acceptedHead"] = null;
  for (const revision of rejected) {
    const index = first.get(revision);
    if (index === undefined || index <= previous) return false;
    previous = index;
    if (accepted && index + 1 < accepted.refGeneration)
      beforeReceipt = revision;
  }
  return !accepted || accepted.proposal.afterRejection === beforeReceipt;
}

function orderedAcceptance(
  { accepted, acceptedHead, settled, rejected }: History,
  first: Settlements,
) {
  if (!accepted) return acceptedHead === null;
  const position = accepted.refGeneration - 1;
  const prior = accepted.proposal.acceptedHead;
  return (
    acceptedHead === accepted.head &&
    first.get(accepted.head) === position &&
    (position === 0 || settled[position - 1] === accepted.base) &&
    !rejected.includes(accepted.head) &&
    (prior === null ||
      ((first.get(prior) ?? position) < position && !rejected.includes(prior)))
  );
}

type Commit = Snapshot["head"];
export type SettingsParents = ReadonlyMap<Commit, Commit>;

// A later observation may establish a previously unknown edge, even
// after a rewind. Only walk edges whose exact parent has been verified.
export function validParent(
  parents: SettingsParents,
  head: Commit,
  base: Commit,
) {
  const known = parents.get(head);
  if (known !== undefined) return known === base;
  let ancestor: Commit | undefined = base;
  let remaining = parents.size;
  while (ancestor !== undefined) {
    if (ancestor === head || remaining-- < 0) return false;
    ancestor = parents.get(ancestor);
  }
  return true;
}

// Legacy checkpoints only prove the parents of decisions. Full operator
// history supplies the additional edges and checks them during replay.
function acyclicParents(
  { accepted, base, rejected, settled, incoming }: History,
  first: Settlements,
  parents?: SettingsParents,
) {
  if (
    incoming &&
    parents &&
    !validParent(parents, incoming.head, incoming.base)
  )
    return false;
  const origin = accepted && accepted.refGeneration > 1 ? undefined : base;
  if (!origin) return true;
  if (origin === settled[0]) return false;
  const known = new Set(rejected);
  if (accepted) known.add(accepted.head);
  if (incoming) known.add(incoming.head);
  let child = origin;
  while (known.has(child)) {
    // A pending child follows the last settlement. Reaching position
    // zero proves the first move's parent is its own descendant.
    const index = first.get(child) ?? settled.length;
    const parent = settled[index - 1];
    if (!parent) return false;
    child = parent;
  }
  return true;
}

// A rewind can settle the same SHA again. Only its first settlement
// could have accepted or rejected it.
export function consistentSettingsHistory(
  snapshot: History,
  parents?: SettingsParents,
) {
  const { incoming, head, refGeneration, settled } = snapshot;
  const first = new Map<typeof Revision.Type, number>();
  for (const [index, revision] of settled.entries()) {
    if (revision === settled[index - 1]) return false;
    if (!first.has(revision)) first.set(revision, index);
  }
  if (
    !orderedAcceptance(snapshot, first) ||
    !orderedRejections(snapshot, first) ||
    !acyclicParents(snapshot, first, parents)
  )
    return false;
  if (incoming) return pendingSettingsMove(snapshot, incoming);
  return (
    settled.length === refGeneration &&
    (refGeneration ? settled.at(-1) === head : head === snapshot.base)
  );
}

// Keep the authenticated tip and every closure, including undecidable
// moves. Rejecting a patch does not change the last accepted receipt.
const historyV1 = [
  "source",
  "base",
  "prior",
  "head",
  "refGeneration",
  "settled",
  "acceptedHead",
  "accepted",
  "rejected",
  "incoming",
] as const;
export const GitSettingsArchive = Schema.Struct({
  version: Schema.Literal(1),
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  ...Struct.pick(GitSettingsSnapshot.fields, historyV1),
});
const archiveFields = (
  snapshot: typeof GitSettingsSnapshot.Type,
): typeof GitSettingsArchive.Type => ({
  version: 1,
  issuer: snapshot.policy.issuer,
  audience: snapshot.policy.audience,
  ...Struct.pick(snapshot, historyV1),
});

// Capture only at reservation and inside a verified transition. Never
// share mutable history with the projection or reseed from a restore.
export const settingsArchive = (snapshot: typeof GitSettingsSnapshot.Type) =>
  structuredClone(archiveFields(snapshot));

const sameArchive = Schema.toEquivalence(GitSettingsArchive);
export const GitSettingsLoad = Schema.Struct({
  snapshot: GitSettingsSnapshot,
  retained: GitSettingsArchive,
}).check(
  Schema.makeFilter(({ snapshot, retained }) =>
    sameArchive(archiveFields(snapshot), retained),
  ),
);

export const GitSettings = Schema.Struct({
  owner: Schema.Literal("git"),
  source: SourceAlias,
  head: Revision,
  effective: ProjectConfig,
});
