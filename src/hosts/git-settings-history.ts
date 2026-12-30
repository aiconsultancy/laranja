import { Schema } from "effect";

import {
  approvalAtMove,
  continuesSettingsReview,
  GitSettingsArchive,
  type GitSettingsSnapshot,
  settingsArchive,
} from "./git-settings-record.ts";

type Archive = typeof GitSettingsArchive.Type;
type Snapshot = typeof GitSettingsSnapshot.Type;
const sameArchive = Schema.toEquivalence(GitSettingsArchive);

// The host supplies the independently retained reservation and every
// subsequent entry. A local projection cannot authenticate this history.
export interface GitSettingsHistory {
  readonly reservation: Archive;
  readonly history: readonly { readonly archive: Archive }[];
}

function advances(prior: Archive, next: Archive) {
  const { incoming: pending, ...previous } = prior;
  const { head, refGeneration, incoming } = next;
  if (refGeneration !== prior.refGeneration + 1 || head === prior.head)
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
    incoming.sequenceAtMove === incoming.review.sequence &&
    approvalAtMove(incoming) !== undefined &&
    sameArchive(next, { ...moved, incoming })
  );
}

function updates(prior: Archive, next: Archive) {
  const { incoming, ...previous } = prior;
  if (!incoming) return false;
  if (next.incoming) {
    const { review } = next.incoming;
    return (
      continuesSettingsReview(incoming, review) &&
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

export function operatorParents(
  snapshot: Snapshot,
  { reservation, history }: GitSettingsHistory,
) {
  const initial = history[0]?.archive;
  if (!initial || !sameArchive(initial, reservation)) return;
  const observed = new Set<Snapshot["head"]>();
  let prior: Archive | undefined;
  for (const { archive } of history) {
    if (
      prior &&
      !(archive.refGeneration === prior.refGeneration
        ? updates(prior, archive)
        : advances(prior, archive))
    )
      return;
    if (archive.incoming) observed.add(archive.incoming.head);
    if (archive.accepted) observed.add(archive.accepted.head);
    prior = archive;
  }
  if (!prior || !sameArchive(prior, settingsArchive(snapshot))) return;
  const origin =
    initial.accepted && initial.accepted.refGeneration > 1
      ? undefined
      : initial.base;
  return { origin, observed };
}
