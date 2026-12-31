import type { JournalWindow, PolicyUse } from "./authority.ts";
import type { Authority } from "./journal.ts";
import {
  compatibleGrants,
  possibleGrant,
  type GrantFact,
  type Rules,
} from "./permissions.ts";

type Version = PolicyUse["policyVersion"];
type PolicySpan = { first: number; last: number; grants: GrantFact[] };
type Timeline = {
  readonly prefix: readonly PolicyUse[];
  readonly windows: readonly JournalWindow[];
  readonly suffix: readonly PolicyUse[];
};

// Each policy version names a single write of the scoped rules object.
// If two retained uses need the same version, that version must have
// remained current between them.
export type PolicySnapshot = {
  readonly rules: typeof Rules.Type;
  readonly authority: Pick<typeof Authority.Type, "policyVersion">;
};

// Within one version put undated admissions first. Between versions,
// use the last boundary whose entire prefix can precede the refresh.
// An earlier boundary can only raise more admission lower bounds.
function refreshPosition(
  steps: readonly PolicyUse[],
  start: number,
  refresh: PolicyUse,
  next: Version,
  through: number,
) {
  const deadline = Math.min(through, refresh.through);
  let gap = start;
  let earliest = 0;
  for (let i = start; i <= steps.length; i++) {
    const before = steps[i - 1];
    const after = steps[i];
    if (after?.policyVersion === refresh.policyVersion) {
      if (after.from > refresh.from) return i;
    } else if (before?.policyVersion === refresh.policyVersion) return i;
    if (!before) continue;
    earliest = Math.max(earliest, before.from);
    if (
      before.policyVersion !== (after?.policyVersion ?? next) &&
      earliest <= deadline
    )
      gap = i;
  }
  return next === refresh.policyVersion ? steps.length : gap;
}

function journalUses({ prefix, windows, suffix }: Timeline) {
  const steps = [...prefix];
  for (const {
    cancellations,
    admission,
    dispatched,
    refresh,
    through,
    after,
  } of windows) {
    const start = steps.length;
    for (const step of cancellations) steps.push(step);
    const dispatcher = admission.at(-1);
    const rollback = dispatcher?.grants.some(
      (grant) => grant.action === "Rollback",
    );
    // Promotions recheck every original grant on dispatch.
    const promotion = dispatched && !rollback;
    const next = after[0]?.policyVersion ?? suffix[0]?.policyVersion;
    if (!next) return;
    if (!promotion) steps.push(...admission);
    if (refresh) {
      const following =
        promotion && dispatcher ? dispatcher.policyVersion : next;
      steps.splice(
        refreshPosition(steps, start, refresh, following, through),
        0,
        refresh,
      );
    }
    if (promotion) steps.push(...admission);
    if (dispatched && rollback && dispatcher) {
      const before = steps.at(-1);
      if (!before) return;
      const { policyVersion } = before;
      // A retry can use different rules unless a later decision proves
      // this version still governed the dispatch.
      steps.push({
        policyVersion,
        from: 0,
        through,
        grants: policyVersion === next ? dispatcher.grants : [],
      });
    }
    steps.push(...after);
  }
  return [...steps, ...suffix];
}

// Fit each version as early as possible, carrying every lower bound
// forward. A version cannot return once another has replaced it.
export function orderedPolicies(
  timeline: Timeline,
  { rules, authority }: PolicySnapshot,
) {
  const sequence = journalUses(timeline);
  if (!sequence) return false;
  const spans = new Map<Version, PolicySpan>();
  let earliest = 0;
  let previous: Version | undefined;
  for (const { policyVersion, grants, from, through } of sequence) {
    earliest = Math.max(earliest, from);
    if (earliest > through) return false;
    const saved = spans.get(policyVersion);
    if (saved && previous !== policyVersion) return false;
    const span = saved ?? { first: through, last: earliest, grants: [] };
    span.first = Math.min(through, span.first);
    span.last = Math.max(earliest, span.last);
    for (const required of grants)
      span.grants.push({ required, from: earliest, through });
    spans.set(policyVersion, span);
    previous = policyVersion;
  }

  let since = 0;
  for (const [version, span] of spans) {
    if (since > span.first) return false;
    const grants = span.grants.map((fact) => ({
      ...fact,
      from: Math.max(fact.from, since),
    }));
    if (!compatibleGrants(grants)) return false;
    if (
      version === authority.policyVersion &&
      !grants.every(({ required, from, through }) =>
        possibleGrant(rules, required, from, through),
      )
    )
      return false;
    since = Math.max(since, span.last);
  }
  return true;
}
