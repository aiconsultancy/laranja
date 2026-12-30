import { Schema } from "effect";

import { CandidatePin, SourceAlias } from "../preview-plan/index.ts";
import { Policy, Principal } from "./access.ts";
import { settingsJournalMatches } from "./change-coordinator.ts";
import {
  approvalAtMove,
  continuesSettingsReview,
  followsSource,
  validParent,
  GitSettingsArchive,
  type GitSettingsSnapshot,
  GitSettingsObservation,
  settingsArchive,
} from "./git-settings-record.ts";
import { Comparison } from "./hosted-change.ts";

type Review = typeof Comparison.Type;
type Archive = typeof GitSettingsArchive.Type;
type Snapshot = typeof GitSettingsSnapshot.Type;
const sameObservation = Schema.toEquivalence(GitSettingsObservation);
const sameReview = Schema.toEquivalence(Comparison);
const sameArchive = Schema.toEquivalence(GitSettingsArchive);

export interface SourceReport {
  readonly comparison: Review;
  readonly bytes: string;
  readonly policy: Snapshot["policy"];
}
export const SettingsRead = Schema.Struct({
  bytes: Schema.String,
  readBy: Principal,
});
export const SettingsCandidate = Schema.Struct({
  pin: CandidatePin,
  available: Schema.Boolean,
});
export const SettingsMoveEvidence = Schema.Struct({
  observed: GitSettingsObservation,
  comparison: Comparison,
  journalAtMove: Schema.String,
  candidateAtMove: SettingsCandidate,
});
export const SettingsDecisionEvidence = Schema.Struct({
  ...SettingsRead.fields,
  by: Principal,
  candidate: SettingsCandidate,
});

// The host supplies the independently retained reservation and every
// subsequent entry. A local projection cannot authenticate this history.
export interface GitSettingsHistory {
  readonly reservation: Archive;
  readonly history: readonly {
    readonly archive: Archive;
    readonly observed: typeof GitSettingsObservation.Type | undefined;
    readonly comparison: Review | undefined;
    readonly candidateAtMove: typeof SettingsCandidate.Type | undefined;
    readonly reports: readonly SourceReport[];
    readonly refresh: typeof SettingsRead.Type | undefined;
    readonly decision: typeof SettingsDecisionEvidence.Type | undefined;
  }[];
}

type Entry = GitSettingsHistory["history"][number];
type Controls = Pick<Snapshot, "policy" | "locked">;
export interface GitSettingsRecovery extends GitSettingsHistory {
  readonly live: Controls;
  readonly history: readonly (Entry &
    Controls & { readonly journalAtMove: string | undefined })[];
}

const samePin = Schema.toEquivalence(CandidatePin);
const sameSource = Schema.toEquivalence(SourceAlias);
const isComparison = Schema.is(Comparison);
const isObservation = Schema.is(GitSettingsObservation);

export function activeCandidate(review: Review, pin: typeof CandidatePin.Type) {
  const row = review.candidates.find(
    (r) => r.pin.candidateId === pin.candidateId,
  );
  return row?.available === true && samePin(row.pin, pin);
}
export function matchesCandidate(
  view: Review,
  pin: typeof CandidatePin.Type,
  live: typeof SettingsCandidate.Type,
) {
  return live.available && samePin(live.pin, pin) && activeCandidate(view, pin);
}

// A source event can overtake its report. The live ref is either the
// exact reported ref or a newer generation of that same candidate.
export function followsReport({
  observed,
  comparison,
  candidateAtMove: live,
}: typeof SettingsMoveEvidence.Type) {
  const row = comparison.candidates.find(
    (r) => r.pin.candidateId === observed.pin.candidateId,
  );
  return row !== undefined && followsSource(row, live, true);
}

// A verified forward move may close before approval or when another
// decision makes its proposal stale. Retain the contemporaneous evidence.
export function matchesObservation(
  archive: Pick<Archive, "source" | "head" | "refGeneration">,
  observed: typeof GitSettingsObservation.Type,
  comparison: Review,
) {
  if (!isObservation(observed) || !isComparison(comparison)) return false;
  if (
    !comparison.history ||
    comparison.sequence !== observed.sequenceAtMove ||
    comparison.streamId !== observed.streamId ||
    !sameSource(observed.source, archive.source) ||
    observed.head !== archive.head ||
    observed.pin.revision !== observed.head ||
    observed.pin.base !== observed.base ||
    observed.refGeneration !== archive.refGeneration
  )
    return false;
  return matchesObservedPin(observed, comparison);
}
function matchesObservedPin(
  observed: typeof GitSettingsObservation.Type,
  comparison: Review,
) {
  const { pin } = observed;
  const row = comparison.candidates.find(
    (c) => c.pin.candidateId === pin.candidateId,
  );
  // A deletion or recreation before the protected move is diagnostic
  // evidence only. Preserve it without establishing a parent edge.
  if (!row || !followsSource({ pin, available: row.available }, row, true))
    return false;
  if (observed.approvalSequence === null && !activeCandidate(comparison, pin))
    return true;
  return approvalSequenceAtMove(comparison, pin) === observed.approvalSequence;
}

export function approvalSequenceAtMove(
  comparison: Review,
  pin: typeof CandidatePin.Type,
) {
  const event = comparison.history?.findLast(
    (d) => d.action === "approve" && d.candidateId === pin.candidateId,
  );
  return event &&
    event.generation === pin.generation &&
    event.revision === pin.revision
    ? event.sequence
    : null;
}

function matchesMove(
  incoming: NonNullable<Archive["incoming"]>,
  { observed, comparison, archive }: Entry,
) {
  return (
    observed !== undefined &&
    comparison !== undefined &&
    matchesObservation(archive, observed, comparison) &&
    sameObservation(incoming, observed) &&
    sameReview(incoming.review, comparison) &&
    incoming.sequenceAtMove === incoming.review.sequence &&
    approvalAtMove(incoming) !== undefined
  );
}

function matchesClosed(
  prior: Archive,
  { archive, comparison, observed }: Entry,
) {
  if (!observed) return comparison === undefined;
  return (
    observed.base === prior.head &&
    comparison !== undefined &&
    matchesObservation(archive, observed, comparison)
  );
}

function advances(prior: Archive, entry: Entry) {
  const { archive: next, reports, refresh, decision } = entry;
  const { incoming: pending, ...previous } = prior;
  const { head, refGeneration, incoming } = next;
  if (
    refresh ||
    decision ||
    reports.length ||
    refGeneration !== prior.refGeneration + 1 ||
    head === prior.head
  )
    return false;
  const settled = pending ? [...prior.settled, pending.head] : prior.settled;
  const moved = { ...previous, head, refGeneration, settled };
  if (!incoming)
    return (
      matchesClosed(prior, entry) &&
      sameArchive(next, { ...moved, settled: [...settled, head] })
    );
  return (
    !settled.includes(head) &&
    incoming.base === prior.head &&
    incoming.head === head &&
    incoming.refGeneration === refGeneration &&
    matchesMove(incoming, entry) &&
    activeCandidate(incoming.review, incoming.pin) &&
    sameArchive(next, { ...moved, incoming })
  );
}

export function reportComparisons(reports: readonly SourceReport[]) {
  return reports.map(({ comparison }) => comparison);
}
function authenticatedReport({ policy, bytes, comparison }: SourceReport) {
  return (
    Schema.is(Policy)(policy) &&
    settingsJournalMatches(policy, bytes, comparison)
  );
}
const isRefresh = Schema.is(SettingsRead);
const isDecision = Schema.is(SettingsDecisionEvidence);
function validRefresh({ reports, refresh, decision }: Entry) {
  return !decision && isRefresh(refresh) && reports.every(authenticatedReport);
}
function closes(incoming: NonNullable<Archive["incoming"]>, entry: Entry) {
  return (
    !entry.refresh &&
    isDecision(entry.decision) &&
    matchesCandidate(incoming.review, incoming.pin, entry.decision.candidate)
  );
}
function updates(prior: Archive, entry: Entry) {
  const {
    archive: next,
    reports,
    observed,
    comparison,
    refresh,
    decision,
  } = entry;
  if (observed || comparison || (!next.incoming && reports.length))
    return false;
  if (!reports.length && sameArchive(prior, next)) return !refresh && !decision;
  const { incoming, ...previous } = prior;
  if (!incoming) return false;
  if (next.incoming) {
    const { review } = next.incoming;
    return (
      validRefresh(entry) &&
      continuesSettingsReview(incoming, review, reportComparisons(reports)) &&
      sameArchive(next, { ...prior, incoming: { ...incoming, review } })
    );
  }
  if (!closes(incoming, entry)) return false;
  const closed = { ...previous, settled: [...prior.settled, incoming.head] };
  if (next.acceptedHead !== incoming.head)
    return sameArchive(next, {
      ...closed,
      rejected: [...prior.rejected, incoming.head],
    });
  return (
    next.accepted !== null &&
    sameArchive(next, {
      ...closed,
      acceptedHead: incoming.head,
      base: incoming.base,
      prior: incoming.proposal.current,
      accepted: {
        ...incoming,
        version: 1,
        lockedAtAcceptance: next.accepted.lockedAtAcceptance,
      },
    })
  );
}

// Keep a verified edge even on a later visit to an undecided SHA.
// A refused contradictory return must not replace a proven parent.
export function checkpointParents(initial: Archive) {
  const parents = new Map<Snapshot["head"], Snapshot["head"]>();
  if (initial.accepted)
    parents.set(initial.accepted.head, initial.accepted.base);
  if (initial.incoming)
    parents.set(initial.incoming.head, initial.incoming.base);
  for (const child of initial.rejected) {
    const index = initial.settled.indexOf(child);
    const parent =
      index === 0 && (!initial.accepted || initial.accepted.refGeneration === 1)
        ? initial.base
        : initial.settled[index - 1];
    if (parent && validParent(parents, child, parent))
      parents.set(child, parent);
  }
  return parents;
}

export function rememberParent(
  parents: Map<Snapshot["head"], Snapshot["head"]>,
  prior: Pick<Archive, "head">,
  { archive, observed, comparison, candidateAtMove }: Entry,
) {
  if (
    !observed ||
    !comparison ||
    observed.base !== prior.head ||
    !candidateAtMove ||
    !matchesCandidate(comparison, observed.pin, candidateAtMove)
  )
    return !archive.incoming;
  if (!validParent(parents, observed.head, observed.base))
    return !archive.incoming;
  parents.set(observed.head, observed.base);
  return true;
}

export function operatorParents(
  snapshot: Snapshot,
  { reservation, history }: GitSettingsHistory,
) {
  const first = history[0];
  if (
    !first ||
    first.refresh ||
    first.decision ||
    first.observed ||
    first.comparison ||
    first.reports.length ||
    !sameArchive(first.archive, reservation)
  )
    return;
  const initial = first.archive;
  const parents = checkpointParents(initial);
  let prior = initial;
  for (const entry of history.slice(1)) {
    const { archive } = entry;
    if (archive.refGeneration === prior.refGeneration) {
      if (!updates(prior, entry)) return;
    } else {
      if (!advances(prior, entry)) return;
      if (!rememberParent(parents, prior, entry)) return;
    }
    prior = archive;
  }
  if (!sameArchive(prior, settingsArchive(snapshot))) return;
  return parents;
}
