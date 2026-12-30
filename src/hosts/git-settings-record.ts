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
  type DecisionEvent,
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

// After a later acceptance, base names its parent and the original
// protected tip may no longer be present in the snapshot.
function knownOrigin({ base, accepted }: Snapshot) {
  return !accepted || accepted.refGeneration === 1 ? base : undefined;
}

export function pendingSettingsMove(
  snapshot: Snapshot,
  tip: typeof incoming.Type,
) {
  return (
    tip.head === snapshot.head &&
    tip.head !== knownOrigin(snapshot) &&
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

// A refresh may move or remove the branch after the observation. It
// cannot change the approved candidate's identity or original approval.
function preservesPin({ pin, sequenceAtMove, review }: Tip, row: Row) {
  const { generation, revision } = row.pin;
  if (generation === pin.generation)
    return (
      row.available &&
      samePin(row.pin, pin) &&
      (row.approvalStatus === "current" || row.approvalStatus === "revoked")
    );
  return (
    generation > pin.generation &&
    review.sequence > sequenceAtMove &&
    row.approvalStatus === "stale" &&
    samePin(row.pin, { ...pin, generation, revision })
  );
}

// Sequence one is the initial source report. Settings journals contain
// only approvals, with gaps for later source reports.
function latestApproval({ review, pin }: Tip) {
  if (review.selection !== null) return;
  let previous = 1;
  let latest: typeof DecisionEvent.Type | undefined;
  for (const event of review.history ?? []) {
    if (
      event.action !== "approve" ||
      event.sequence <= previous ||
      event.sequence > review.sequence
    )
      return;
    if (event.candidateId === pin.candidateId) latest = event;
    previous = event.sequence;
  }
  return latest;
}

export function approvalAtMove(tip: Tip) {
  const { pin, review, approvalSequence, sequenceAtMove } = tip;
  const rows = review.candidates.filter(
    (row) => row.pin.candidateId === pin.candidateId,
  );
  const row = rows[0];
  if (rows.length !== 1 || !row?.approval || !preservesPin(tip, row)) return;
  const event = latestApproval(tip);
  if (
    event?.sequence === approvalSequence &&
    event.sequence <= sequenceAtMove &&
    sequenceAtMove <= review.sequence &&
    event.generation === pin.generation &&
    event.revision === pin.revision &&
    sameDecision(event, row.approval)
  )
    return { by: event.by, current: row.approvalStatus === "current" };
  return undefined;
}

type Settlements = ReadonlyMap<typeof Revision.Type, number>;

function orderedRejections(
  { rejected, accepted }: Snapshot,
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
  { accepted, acceptedHead, settled, rejected }: Snapshot,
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

// A rewind can settle the same SHA again. Only its first settlement
// could have accepted or rejected it.
export function consistentSettingsHistory(snapshot: Snapshot) {
  const { incoming, head, refGeneration, settled } = snapshot;
  const origin = knownOrigin(snapshot);
  if (origin && (origin === settled[0] || snapshot.rejected.includes(origin)))
    return false;
  const first = new Map<typeof Revision.Type, number>();
  for (const [index, revision] of settled.entries()) {
    if (revision === settled[index - 1]) return false;
    if (!first.has(revision)) first.set(revision, index);
  }
  if (
    !orderedAcceptance(snapshot, first) ||
    !orderedRejections(snapshot, first)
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
