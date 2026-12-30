import { Schema } from "effect";

import { CandidatePin, SourceAlias } from "../preview-plan/index.ts";
import {
  approvalAtMove,
  continuesSettingsReview,
  consistentSettingsHistory,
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

// The host supplies the independently retained reservation and every
// subsequent entry. A local projection cannot authenticate this history.
export interface GitSettingsHistory {
  readonly reservation: Archive;
  readonly history: readonly {
    readonly archive: Archive;
    readonly observed: typeof GitSettingsObservation.Type | undefined;
    readonly comparison: Review | undefined;
    readonly reports: readonly Review[];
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

// A verified forward move may close before approval or when another
// decision makes its proposal stale. Retain the contemporaneous evidence.
function matchesClosed({ archive, comparison, observed }: Entry) {
  if (!observed) return comparison === undefined;
  if (!isObservation(observed) || !isComparison(comparison)) return false;
  if (
    !comparison.history ||
    comparison.sequence !== observed.sequenceAtMove ||
    comparison.streamId !== observed.streamId ||
    !sameSource(observed.source, archive.source) ||
    observed.head !== archive.head ||
    observed.refGeneration !== archive.refGeneration
  )
    return false;
  const { pin } = observed;
  const row = comparison.candidates.find(
    (c) => c.pin.candidateId === pin.candidateId,
  );
  if (!row?.available || !samePin(row.pin, pin)) return false;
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
  { observed, comparison }: Entry,
) {
  return (
    observed !== undefined &&
    comparison !== undefined &&
    sameObservation(incoming, observed) &&
    sameReview(incoming.review, comparison) &&
    incoming.sequenceAtMove === incoming.review.sequence &&
    approvalAtMove(incoming) !== undefined
  );
}

function advances(prior: Archive, entry: Entry) {
  const { archive: next, reports } = entry;
  const { incoming: pending, ...previous } = prior;
  const { head, refGeneration, incoming } = next;
  if (
    reports.length ||
    refGeneration !== prior.refGeneration + 1 ||
    head === prior.head
  )
    return false;
  const settled = pending ? [...prior.settled, pending.head] : prior.settled;
  const moved = { ...previous, head, refGeneration, settled };
  if (!incoming)
    return (
      matchesClosed(entry) &&
      sameArchive(next, { ...moved, settled: [...settled, head] })
    );
  return (
    !settled.includes(head) &&
    incoming.base === prior.head &&
    incoming.head === head &&
    incoming.refGeneration === refGeneration &&
    matchesMove(incoming, entry) &&
    sameArchive(next, { ...moved, incoming })
  );
}

function updates(
  prior: Archive,
  { archive: next, reports, observed, comparison }: Entry,
) {
  if (observed || comparison || (!next.incoming && reports.length))
    return false;
  if (!reports.length && sameArchive(prior, next)) return true;
  const { incoming, ...previous } = prior;
  if (!incoming) return false;
  if (next.incoming) {
    const { review } = next.incoming;
    return (
      continuesSettingsReview(incoming, review, reports) &&
      sameArchive(next, { ...prior, incoming: { ...incoming, review } })
    );
  }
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

// A refused return to the original tip must not poison future recovery.
// All other first-time edges point to earlier settlements.
function parentHistory(initial: Archive) {
  const origin =
    initial.accepted && initial.accepted.refGeneration > 1
      ? undefined
      : initial.base;
  const observed = new Set<Snapshot["head"]>(initial.rejected);
  if (initial.incoming) observed.add(initial.head);
  if (initial.accepted) observed.add(initial.accepted.head);
  const parents = { origin, observed };
  const remember = (prior: Archive, { archive, observed: move }: Entry) => {
    if (
      !move ||
      move.base !== prior.head ||
      prior.settled.includes(archive.head)
    )
      return;
    observed.add(archive.head);
    if (
      !archive.incoming &&
      archive.head === origin &&
      !consistentSettingsHistory(archive, parents)
    )
      observed.delete(archive.head);
  };
  return { parents, remember };
}

export function operatorParents(
  snapshot: Snapshot,
  { reservation, history }: GitSettingsHistory,
) {
  const first = history[0];
  if (
    !first ||
    first.observed ||
    first.comparison ||
    first.reports.length ||
    !sameArchive(first.archive, reservation)
  )
    return;
  const initial = first.archive;
  const { parents, remember } = parentHistory(initial);
  let prior = initial;
  for (const entry of history.slice(1)) {
    const { archive } = entry;
    if (archive.refGeneration === prior.refGeneration) {
      if (!updates(prior, entry)) return;
    } else {
      if (!advances(prior, entry)) return;
      remember(prior, entry);
    }
    prior = archive;
  }
  if (!sameArchive(prior, settingsArchive(snapshot))) return;
  return parents;
}
