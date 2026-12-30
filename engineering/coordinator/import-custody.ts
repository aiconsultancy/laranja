import { createHash } from "node:crypto";

import { Option, Schema } from "effect";

import { policyUse } from "./authority.ts";
import { Target } from "./delivery.ts";
import type { Scope } from "./environment.ts";
import {
  decisionWindow,
  executionWindows,
  receiptExecutionLimit,
  sameOrder,
  sameDecision,
  orderedPolicies,
  decisionUse,
  type Decision,
  HandoverApproval,
  type PolicySnapshot,
  type InspectionPolicy,
} from "./handover-approval.ts";
import { OrderDigest } from "./handover-order.ts";
import type { Order } from "./handover-records.ts";
import {
  ImportSource as Source,
  legacySource,
  decodeSource,
  sameStaging,
  matchesImport,
  type InspectionStore,
} from "./handover.ts";

const exact = Schema.toEquivalence(Target);
export const importSourceKey = "migration:source";
export const readSource = (kv: Pick<InspectionStore, "get">) =>
  Option.getOrUndefined(decodeSource(kv.get(importSourceKey)));
// Supplemental readback evidence only. Keep the existing source and
// index shapes readable by older coordinators during rollback.
export const stagingKey = "migration:current-import";
const CurrentImport = Schema.Struct({
  execution: HandoverApproval,
  rawOrder: OrderDigest,
  version: Source.fields.version,
});
const decodeCurrent = Schema.decodeUnknownOption(CurrentImport, {
  onExcessProperty: "error",
});
function currentStaging(
  kv: InspectionStore,
  execution: typeof HandoverApproval.Type,
  source: typeof Source.Type,
) {
  const stored = decodeCurrent(kv.get(stagingKey));
  return (
    Option.isSome(stored) &&
    stored.value.rawOrder === execution.digest &&
    sameDecision(stored.value.execution, execution) &&
    stored.value.version === source.version
  );
}
export const importIndexKey = "migration:executed-imports";
export const ImportIndex = Schema.Struct({
  legacy: Schema.NullOr(Source),
  executed: Schema.NonEmptyArray(OrderDigest).check(
    Schema.isMaxLength(receiptExecutionLimit),
  ),
});
const decode = Schema.decodeUnknownOption(ImportIndex, {
  onExcessProperty: "error",
});
const sameLegacy = Schema.toEquivalence(ImportIndex.fields.legacy);

// Converted histories can exceed a single SQLite value. Both the frozen
// export and the live replay enumerate fixed-width order digests by key.
export const ImportInventoryDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ImportInventoryDigest"));
export function inventoryDigest(imports: readonly Decision[]) {
  const digest = createHash("sha256").update("laranja.import-inventory.v1\0");
  for (const { approval } of imports) digest.update(approval.digest);
  return ImportInventoryDigest.make(digest.digest("hex"));
}

// The approval book includes unused orders. Keep an independent list of
// executed Import digests so a missing execution cannot free its label.
export function matchesImports(
  kv: InspectionStore,
  imports: readonly Decision[],
  current?: typeof OrderDigest.Type,
) {
  const raw = kv.get(importIndexKey);
  // Signed staging writes the pin and index atomically. Even if every
  // execution is lost, the pin rules out a pre-approval source.
  if (raw === undefined)
    return (
      current === undefined &&
      imports.length === 0 &&
      kv.get(stagingKey) === undefined
    );
  const index = Option.getOrUndefined(decode(raw));
  const legacy = legacySource(kv);
  if (
    !index ||
    // stagingLabels prepends the exact order atomically with the source.
    // The remaining rows reserve labels and are not chronological.
    (current !== undefined && index.executed[0] !== current) ||
    index.executed.length !== imports.length ||
    legacy === undefined ||
    !sameLegacy(index.legacy, legacy)
  )
    return false;
  const keys = new Set(index.executed);
  return imports.every(({ approval }) => keys.has(approval.digest));
}

// Readback can prove staging without establishing authority to Pause.
// Check every retained comparison against the same source as the pilot.
export function signedStaging(
  kv: InspectionStore,
  source: typeof Source.Type,
  order: typeof Order.Type,
  digest: typeof OrderDigest.Type,
  policy: InspectionPolicy,
  now: number,
) {
  const history = beforeTransfer(kv, source, policy, now);
  return !!history && corroborates(kv, source, order, digest, policy, history);
}

function beforeTransfer(
  kv: InspectionStore,
  source: typeof Source.Type,
  policy: InspectionPolicy,
  now: number,
): StagingHistory | undefined {
  const history = executionWindows(
    kv,
    source.instruction.scope,
    now,
    receiptExecutionLimit,
  );
  if (!history || history.transitions.size) return;
  return {
    imports: history.imports,
    timeline: {
      prefix: [],
      windows: [],
      suffix: [policyUse(policy.authority, now)],
    },
    transitions: [],
  };
}

type StagingHistory = {
  imports: readonly Decision[];
  timeline: Parameters<typeof orderedPolicies>[0];
  transitions: readonly Decision[];
};

function corroborates(
  kv: InspectionStore,
  source: typeof Source.Type,
  order: typeof Order.Type | undefined,
  digest: typeof OrderDigest.Type,
  policy: InspectionPolicy,
  { imports, timeline, transitions }: StagingHistory,
) {
  const latest = imports.find(({ approval }) => approval.digest === digest);
  const legacy = legacySource(kv);
  if (
    !latest ||
    (order !== undefined &&
      (!sameOrder(latest.approval.order, order) ||
        !currentStaging(kv, latest.approval, source))) ||
    !sameStaging(latest.approval.order, source) ||
    legacy === undefined ||
    !matchesImports(kv, imports, digest) ||
    !orderedPolicies(
      // Require a feasible execution of the indexed order after all
      // earlier stagings, including ties within one generation.
      {
        ...timeline,
        prefix: [decisionUse(latest), ...timeline.prefix],
      },
      imports,
      transitions,
      policy,
    )
  )
    return false;
  const stages = imports.map(({ approval }) => approval.order);
  return !!matchesImport(
    source,
    stages,
    source.target,
    undefined,
    legacy ?? undefined,
  );
}

// The index predates the supplemental pin. Its head still names the
// current Import even if the pin is absent. Neither existed before indexing.
export function intactStaging(
  kv: InspectionStore,
  source: typeof Source.Type | undefined,
  policy: PolicySnapshot,
  at: number | StagingHistory,
) {
  const raw = kv.get(stagingKey);
  const index = kv.get(importIndexKey);
  if (raw === undefined && index === undefined) return true;
  if (!source) return false;
  const history =
    typeof at === "number" ? beforeTransfer(kv, source, policy, at) : at;
  if (!history) return false;
  if (raw === undefined) {
    const saved = Option.getOrUndefined(decode(index));
    return (
      !!saved &&
      corroborates(kv, source, undefined, saved.executed[0], policy, history)
    );
  }
  const saved = Option.getOrUndefined(decodeCurrent(raw));
  return (
    !!saved &&
    corroborates(
      kv,
      source,
      saved.execution.order,
      saved.rawOrder,
      policy,
      history,
    )
  );
}

// Reserve room for Pause, Activate and Restore in the signed receipt
// reader. Existing active installations may have longer histories.
export const executionLimits = {
  Pause: receiptExecutionLimit - 3,
  Activate: receiptExecutionLimit - 2,
  Active: receiptExecutionLimit,
};
type Scan = keyof typeof executionLimits;
function executedStages(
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
  return imports;
}

export function stagingLabels(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  source: typeof Source.Type,
  phase: Scan,
  now: number,
  policy: PolicySnapshot,
  proposed?: typeof HandoverApproval.Type,
) {
  if (source.target.scope !== scope) return;
  const legacy = legacySource(kv);
  if (legacy === undefined) return;
  const imports = executedStages(
    kv,
    scope,
    source,
    phase,
    now,
    policy,
    proposed,
  );
  if (!imports) return;
  const stages = imports.map(({ approval }) => approval.order);
  let preserve: typeof Source.Type | undefined;
  if (proposed) {
    const prior = readSource(kv);
    if (!prior && (kv.get(importSourceKey) !== undefined || stages.length))
      return;
    if (
      prior &&
      stages.length &&
      !stages.some((row) => sameStaging(row, prior))
    )
      return;
    if (!stages.length) {
      if (legacy) return;
      preserve = prior;
    }
    stages.push(proposed.order);
  }
  const staging = matchesImport(
    source,
    stages,
    source.target,
    undefined,
    legacy ?? preserve,
  );
  if (!staging) return;
  const index =
    proposed &&
    ImportIndex.make({
      legacy: legacy ?? preserve ?? null,
      // The first digest and the current source are committed together.
      executed: [
        proposed.digest,
        ...imports
          .map(({ approval }) => approval.digest)
          .filter((digest) => digest !== proposed.digest),
      ],
    });
  return { labels: staging.labels, preserve, index };
}
