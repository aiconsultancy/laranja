import { Option, Schema } from "effect";

import { policyUse } from "./authority.ts";
import { Target } from "./delivery.ts";
import type { Scope } from "./environment.ts";
import {
  decisionWindow,
  executionWindows,
  receiptExecutionLimit,
  sameOrder,
  orderedPolicies,
  decisionUse,
  type Decision,
  type HandoverApproval,
  type PolicySnapshot,
} from "./handover-approval.ts";
import { OrderDigest } from "./handover-order.ts";
import type { ImportSource as Source, InspectionStore } from "./handover.ts";

const exact = Schema.toEquivalence(Target);
export const importIndexKey = "migration:executed-imports";
const decode = Schema.decodeUnknownOption(
  Schema.NonEmptyArray(OrderDigest).check(
    Schema.isMaxLength(receiptExecutionLimit),
  ),
);

// The approval book includes unused orders. Keep an independent list of
// executed Import digests so a missing execution cannot free its label.
export function matchesImports(
  kv: InspectionStore,
  imports: readonly Decision[],
) {
  const raw = kv.get(importIndexKey);
  if (raw === undefined) return imports.length === 0;
  const index = Option.getOrUndefined(decode(raw));
  if (!index || index.length !== imports.length) return false;
  const keys = new Set(index);
  return imports.every(({ approval }) => keys.has(approval.digest));
}

// Reserve room for Pause, Activate and Restore in the signed receipt
// reader. Existing active installations may have longer histories.
export const executionLimits = {
  Pause: receiptExecutionLimit - 3,
  Activate: receiptExecutionLimit - 2,
  Active: receiptExecutionLimit,
};
export type Scan = keyof typeof executionLimits;
export function executedStages(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  source: typeof Source.Type,
  phase: Scan,
  now: number,
  policy: PolicySnapshot,
  proposed?: typeof HandoverApproval.Type,
) {
  const limit = executionLimits[phase];
  const saved = executionWindows(kv, scope, now, limit);
  if (!saved || !matchesImports(kv, saved.imports)) return;
  const { imports, transitions } = saved;
  const gates: Decision[] = [];
  if (transitions.has("Restore") || (phase === "Pause" && transitions.size))
    return;
  for (const tag of ["Pause", "Activate"] as const) {
    const gate = transitions.get(tag);
    if (!gate) continue;
    const { instruction, target } = gate.approval.order;
    if (
      instruction._tag !== tag ||
      instruction.epoch !== (tag === "Pause" ? 1 : 2) ||
      !exact(target, source.target)
    )
      return;
    gates.push(gate);
  }
  if (proposed) {
    const prior = imports.find(
      ({ approval }) => approval.digest === proposed.digest,
    );
    if (
      prior
        ? prior.approval.approvedAt >= proposed.approvedAt ||
          !sameOrder(prior.approval.order, proposed.order)
        : imports.length === limit
    )
      return;
    const next = decisionWindow(kv, proposed, now, proposed);
    if (!next) return;
    // A replacement counts once in storage. Its earlier execution still
    // has to fit before the renewed approval in the current history.
    gates.push(next);
  }
  if (
    !orderedPolicies(
      {
        prefix: gates.map(decisionUse),
        windows: [],
        suffix: [policyUse(policy.authority, now)],
      },
      imports,
      gates,
      policy,
    )
  )
    return;
  const executed = new Set(imports.map(({ approval }) => approval.digest));
  if (proposed) executed.add(proposed.digest);
  return {
    stages: imports.map(({ approval }) => approval.order),
    executed: [...executed],
  };
}
