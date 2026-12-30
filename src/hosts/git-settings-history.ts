import { Schema } from "effect";

import {
  approvalAtMove,
  continuesSettingsReview,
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
    return sameArchive(next, { ...moved, settled: [...settled, head] });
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

// A verified forward move also proves its parent when approval was late.
// An undecided rewind or a mismatched base cannot supply that edge.
function knownParent(prior: Archive, { archive, observed }: Entry) {
  return (
    archive.incoming ||
    (observed?.approvalSequence === null &&
      observed.base === prior.head &&
      observed.head === archive.head &&
      observed.refGeneration === archive.refGeneration &&
      !prior.settled.includes(archive.head))
  );
}

export function operatorParents(
  snapshot: Snapshot,
  { reservation, history }: GitSettingsHistory,
) {
  const first = history[0];
  if (
    !first ||
    first.reports.length ||
    !sameArchive(first.archive, reservation)
  )
    return;
  const initial = first.archive;
  const observed = new Set<Snapshot["head"]>();
  if (initial.incoming) observed.add(initial.head);
  if (initial.accepted) observed.add(initial.accepted.head);
  let prior = initial;
  for (const entry of history.slice(1)) {
    const { archive } = entry;
    if (archive.refGeneration === prior.refGeneration) {
      if (!updates(prior, entry)) return;
    } else {
      if (!advances(prior, entry)) return;
      if (knownParent(prior, entry)) observed.add(archive.head);
    }
    prior = archive;
  }
  if (!sameArchive(prior, settingsArchive(snapshot))) return;
  const origin =
    initial.accepted && initial.accepted.refGeneration > 1
      ? undefined
      : initial.base;
  return { origin, observed };
}
