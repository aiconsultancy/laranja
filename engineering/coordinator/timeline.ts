import { Option, Schema } from "effect";

import { initialState } from "../../src/release/index.ts";
import { journalChronology, policyUse } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  Environment,
  type Generation,
  inFlight,
  type Scope,
} from "./environment.ts";
import {
  inspectJournal,
  linkedJournalEvidence,
  reconcileKey,
  startedEmpty,
  type JournalReader,
  type RollbackRecoveryReceipt,
} from "./journal.ts";
import { orderedPolicies, type PolicySnapshot } from "./policy-order.ts";

const strict = { onExcessProperty: "error" } as const;
const decodeModel = Schema.decodeUnknownOption(
  Environment.definition.state,
  strict,
);
const decodeApplied = Schema.decodeUnknownOption(Schema.NullOr(Target), strict);

function readEnvironment(kv: JournalReader) {
  const state = Option.getOrUndefined(decodeModel(kv.get("state")));
  const applied = Option.getOrUndefined(decodeApplied(kv.get("applied")));
  if (
    !state?.staticScope ||
    applied === undefined ||
    !startedEmpty(kv) ||
    kv.get("dispatch") !== true
  )
    return;
  return { state, applied, scope: state.staticScope };
}

// The verified release with no reservation, switch or failure outstanding.
export function settledRelease(kv: JournalReader) {
  const saved = readEnvironment(kv);
  if (!saved) return;
  const { state, applied, scope } = saved;
  if (
    state._tag !== "idle" ||
    state.failed ||
    !state.liveEvidence ||
    kv.get("pending") !== undefined ||
    !applied ||
    applied.scope !== scope ||
    applied.generation !== state.generation ||
    applied.plan.release !== state.live ||
    applied.plan.evidence !== state.liveEvidence
  )
    return;
  return applied;
}

// Replay from the empty start. Observe moves live into rollback, so both
// slots must match before it can settle.
function releaseTimeline(
  kv: JournalReader,
  scope: typeof Scope.Type,
  through: number,
) {
  const saved = readEnvironment(kv);
  if (!saved || saved.scope !== scope || !linkedJournalEvidence(kv)) return;
  const { state, applied } = saved;
  const since = kv.get("appliedAt");
  const acknowledged =
    inFlight(state) && state.generation === applied?.generation;
  if (
    state._tag !== "idle" &&
    !acknowledged &&
    kv.get(reconcileKey(state)) !== undefined
  )
    return;
  // Only a landed switch has an acknowledgement time.
  if (!applied) {
    if (since !== undefined) return;
  } else if (!Schema.is(Schema.Natural)(since) || since > through) return;
  const chronology = journalChronology(
    kv,
    initialState,
    state,
    applied,
    since,
    through,
  );
  if (
    !inspectJournal(kv, initialState, null, state, applied, chronology.record)
  )
    return;
  const windows = chronology.finish(
    acknowledged,
    kv.get("pending") !== undefined,
  );
  return windows && { windows, applied, acknowledged };
}

export function switchJournal(
  kv: JournalReader,
  scope: typeof Scope.Type,
  through: number,
  policy: PolicySnapshot,
) {
  const result = releaseTimeline(kv, scope, through);
  if (
    result &&
    orderedPolicies(
      {
        prefix: [],
        windows: result.windows,
        suffix: [policyUse(policy.authority, through)],
      },
      policy,
    )
  )
    return result;
  return undefined;
}

export function afterPredecessor(
  kv: JournalReader,
  scope: typeof Scope.Type,
  generation: typeof Generation.Type,
  through: number,
  policy: PolicySnapshot,
  claim?: typeof RollbackRecoveryReceipt.Type,
) {
  if (claim && claim.recordedAt > through) return false;
  const prior = switchJournal(kv, scope, through, policy);
  if (!prior || prior.acknowledged) return false;
  if (!prior.applied) return generation === 0;
  return prior.applied.generation === generation;
}
