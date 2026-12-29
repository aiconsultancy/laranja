import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { encodeFence, fenceMaxSize, State } from "../../src/release/index.ts";
import { deny, journalChronology, policyUse, unobserved } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Generation, inFlight, ReleaseId, Scope } from "./environment.ts";
import {
  approvedOrder,
  checkedOrder,
  committedApprovals,
  decisionWindow,
  executedBy,
  executionWindows,
  handoverExecutions,
  receiptExecutionLimit,
  sameDecision,
  sameOrder,
  recordExecution,
  reopeningSequence,
  orderedPolicies,
  decisionUse,
  type Decision,
  type HandoverApproval,
  type PolicySnapshot,
} from "./handover-approval.ts";
import { emptyInspection } from "./handover-order.ts";
import {
  currentHandover,
  ImportSource as Source,
  Epoch,
  handover,
  idlePointer,
  type InspectionStore,
  HandoverInstruction,
  permits,
  readyToFence,
  savedHandover,
  transitionReceipts,
} from "./handover.ts";
import {
  hasJournal,
  inspectJournal,
  linkedJournalEvidence,
  reconcileKey,
  recoveryHoldKey,
} from "./journal.ts";
import { verifyPilot } from "./proof.ts";
import {
  confirmReopening,
  findReopening,
  hasReopening,
  reopenPilot,
  reopeningRecord,
} from "./reopening.ts";
import { type Bindings, confirmed } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
  HANDOVER?: string;
}

const conflict = () => deny(409);
const exact = Schema.toEquivalence(Target);
const samePointer = Schema.toEquivalence(State);
const encodePointer = Schema.encodeEffect(Schema.fromJsonString(State));
const key = "release";
const backup = "migration:source";
const legacyKey = "migration:legacy-source";
export const reservationKey = "migration:reservations";
const reserved = reservationKey + ":";
const hasReservations = (kv: InspectionStore) =>
  kv.get(reservationKey) !== undefined ||
  Array.from(kv.list({ prefix: reserved, limit: 1 })).length > 0;
export const hasImport = (kv: InspectionStore) =>
  kv.get(backup) !== undefined ||
  kv.get(legacyKey) !== undefined ||
  hasReservations(kv);
export const canSeed = (kv: SyncKvStorage, bindings: TrustedBindings) =>
  bindings.HANDOVER === undefined &&
  Array.from(kv.list({ limit: 1 })).length === 0;
const maxPilotPointerSize = 64 * 1024;
const sameSource = Schema.toEquivalence(Source);
const decodeSource = Schema.decodeUnknownOption(Source, {
  onExcessProperty: "error",
});
const readSource = (kv: Pick<InspectionStore, "get">) =>
  Option.getOrUndefined(decodeSource(kv.get(backup)));
const marker = (source: typeof Source.Type) =>
  encodeFence(source.version, source.instruction.original).pipe(
    Effect.mapError(conflict),
  );

const readPilot = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  maxSize = maxPilotPointerSize,
) {
  const item = yield* Effect.tryPromise({
    try: () => bucket.get(key),
    catch: conflict,
  });
  if (!item || item.size <= 0 || item.size > maxSize)
    return yield* Effect.fail(conflict());
  const bytes = yield* Effect.tryPromise({
    try: () => item.arrayBuffer(),
    catch: conflict,
  });
  if (bytes.byteLength !== item.size) return yield* Effect.fail(conflict());
  // Keep a BOM visible and reject invalid UTF-8 so text equality compares
  // the exact canonical bytes in R2.
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: conflict,
  });
  return {
    text,
    etag: item.etag,
    version: item.version,
    stamp: item.customMetadata?.["approval"],
  };
});

// The pilot write path requires an ordinary State. Its serving path can read
// the imported snapshot from this marker while the writer remains fenced.
export const checkWriter = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  bindings: TrustedBindings,
  request: Request,
  scope: typeof Scope.Type,
) {
  if (
    bindings.HANDOVER === undefined &&
    currentHandover(kv) === null &&
    !hasImport(kv)
  ) {
    // A fresh environment requires exclusive ownership. A pilot pointer, even
    // an empty one, requires the existing handover protocol instead.
    const pilot = yield* Effect.tryPromise({
      try: () => bindings.STORE.head(key),
      catch: conflict,
    });
    if (pilot) return yield* Effect.fail(conflict());
    return;
  }
  const epoch = Schema.decodeUnknownOption(Schema.fromJsonString(Epoch))(
    request.headers.get("X-Laranja-Epoch"),
  );
  const source = readSource(kv);
  if (
    bindings.HANDOVER !== scope ||
    !source ||
    Option.isNone(epoch) ||
    !permits(kv, { scope, epoch: epoch.value, writer: "coordinator" })
  )
    return yield* Effect.fail(conflict());
  const expected = yield* marker(source);
  if ((yield* readPilot(bindings.STORE, fenceMaxSize)).text !== expected)
    return yield* Effect.fail(conflict());
});

export function matchesTarget(
  pointer: typeof State.Type,
  target: typeof Target.Type,
) {
  return (
    pointer.current !== null &&
    Generation.make(pointer.generation) === target.generation &&
    ReleaseId.make(pointer.current) === target.plan.release &&
    pointer.currentEvidence === target.plan.evidence
  );
}

type Staging = Pick<
  typeof HandoverApproval.Type.order,
  "instruction" | "target"
>;
const sameInstruction = Schema.toEquivalence(HandoverInstruction);
const sameStaging = (a: Staging, b: Staging) =>
  sameInstruction(a.instruction, b.instruction) && exact(a.target, b.target);

// A source superseded before execution rows existed can reserve a label,
// but can never count as an approval or establish authority.
function legacySource(kv: Pick<InspectionStore, "get">) {
  const raw = kv.get(legacyKey);
  return raw === undefined ? null : Option.getOrUndefined(decodeSource(raw));
}

// Reserve room for Pause, Activate and Restore in the signed receipt
// reader. Existing active installations may have longer histories.
const executionLimits = {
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
  proposed?: typeof HandoverApproval.Type,
) {
  const limit = executionLimits[phase];
  // Retain one target per generation, even for many renewed orders.
  const imports = new Map<typeof Target.Type.generation, Staging>();
  let count = 0;
  let renewal = false;
  for (const step of handoverExecutions(kv, scope, limit)) {
    if (!step) return;
    count++;
    if (proposed && step.digest === proposed.digest) {
      if (
        step.approvedAt >= proposed.approvedAt ||
        !sameOrder(step.order, proposed.order)
      )
        return;
      renewal = true;
    }
    const { instruction, target } = step.order;
    if (instruction._tag === "Import") {
      const prior = imports.get(target.generation);
      if (prior && !sameStaging(prior, step.order)) return;
      imports.set(target.generation, { instruction, target });
      continue;
    }
    if (
      phase === "Pause" ||
      instruction._tag === "Restore" ||
      !exact(target, source.target)
    )
      return;
  }
  if (proposed && !renewal && count === limit) return;
  return [...imports.values()];
}

function stagingLabels(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  source: typeof Source.Type,
  phase: Scan,
  proposed?: typeof HandoverApproval.Type,
) {
  if (source.target.scope !== scope) return;
  const legacy = legacySource(kv);
  if (legacy === undefined) return;
  const stages = executedStages(kv, scope, source, phase, proposed);
  if (!stages) return;
  let preserve: typeof Source.Type | undefined;
  if (proposed) {
    const prior = readSource(kv);
    if (!prior && (kv.get(backup) !== undefined || stages.length)) return;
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
  return staging && { labels: staging.labels, preserve };
}

const operation = Target.fields.operation;
type Operation = typeof operation.Type;
export const FrozenImportDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("FrozenImportDigest"));
const Binding = Schema.Struct({
  epoch: Epoch,
  source: Source,
  legacy: Schema.NullOr(Source),
});
const sameBinding = Schema.toEquivalence(Binding);
const strict = { onExcessProperty: "error" } as const;
const header = Schema.decodeUnknownOption(
  Schema.Struct({ digest: FrozenImportDigest, binding: Binding }),
  strict,
);
const Boundary = Schema.Struct({
  digest: FrozenImportDigest,
  previous: Schema.NullOr(operation),
  next: Schema.NullOr(operation),
});
const boundary = Schema.decodeUnknownOption(Boundary, strict);
// '!' sorts before every operation character, '~' after every operation.
// Repeat both endpoints in the key so a changed value cannot widen a gap.
export const boundaryKey = ({ next, previous }: typeof Boundary.Type) =>
  reserved + (next ?? "~") + "!" + (previous ?? "");

function activeImport(kv: InspectionStore, scope: typeof Scope.Type) {
  const gate = currentHandover(kv);
  const source = readSource(kv);
  const legacy = legacySource(kv);
  if (
    !source ||
    legacy === undefined ||
    gate?.writer !== "coordinator" ||
    gate.scope !== scope ||
    source.target.scope !== scope ||
    source.instruction.scope !== scope ||
    !samePointer(gate.pointer, source.instruction.original)
  )
    return;
  // Until the first coordinator switch, Pause's acknowledgement is a
  // second record of the imported operation, including on legacy installs.
  const applied = kv.get("applied");
  if (
    !Schema.is(Target)(applied) ||
    applied.scope !== scope ||
    applied.generation < source.target.generation ||
    (applied.generation === source.target.generation &&
      !exact(applied, source.target))
  )
    return;
  return { epoch: gate.epoch, source, legacy };
}

// Only the offline upgrader scans a complete frozen snapshot.
export function legacyImportSnapshot(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  frozenRows: number,
  policy: PolicySnapshot,
  now: number,
  staticOrigin?: typeof Target.Type,
) {
  if (
    hasReservations(kv) ||
    hasReopening(kv) ||
    kv.get(recoveryHoldKey) !== undefined ||
    !linkedJournalEvidence(kv)
  )
    return;
  const binding = activeImport(kv, scope);
  const history = transitionReceipts(kv, scope);
  const saved = executionWindows(kv, scope, now, frozenRows);
  if (
    !binding ||
    !history ||
    !saved ||
    saved.imports.length + saved.transitions.size <= receiptExecutionLimit
  )
    return;
  const audit = inspectTransfer(kv, binding.source, history, saved, now, {
    staticOrigin,
  });
  if (
    !audit ||
    (inFlight(history.state) &&
      history.state.generation !== history.applied.generation &&
      audit.staging.labels.has(history.state.operation)) ||
    !orderedPolicies(
      {
        prefix: audit.gates.map(decisionUse),
        windows: audit.times.windows,
        suffix: [policyUse(policy.authority, now)],
      },
      saved.imports,
      audit.gates,
      policy,
    )
  )
    return;
  return { binding, labels: audit.staging.labels };
}

export function importedOperations(
  kv: InspectionStore,
  scope: typeof Scope.Type,
) {
  if (kv.get(backup) === undefined)
    return currentHandover(kv) === null &&
      !hasImport(kv) &&
      handoverExecutions(kv, scope, 0).next().done
      ? new Set<Operation>()
      : undefined;
  const binding = activeImport(kv, scope);
  if (!binding) return;
  const saved = kv.get(reservationKey);
  if (saved === undefined)
    return hasReservations(kv)
      ? undefined
      : stagingLabels(kv, scope, binding.source, "Active")?.labels;
  const index = Option.getOrUndefined(header(saved));
  if (!index || !sameBinding(index.binding, binding)) return;
  return {
    has(label: Operation) {
      // Only a proved open interval is free. If a boundary disappears,
      // the successor still names it, and cannot cover the resulting gap.
      for (const [key, raw] of kv.list({
        prefix: reserved,
        startAfter: reserved + label,
        limit: 1,
      })) {
        const row = Option.getOrUndefined(boundary(raw));
        if (
          !row ||
          row.digest !== index.digest ||
          key !== boundaryKey(row) ||
          (row.previous !== null && row.previous >= label) ||
          (row.next !== null && row.next < label)
        )
          return;
        return row.next === label;
      }
      return undefined;
    },
  };
}

const verifiedSource = Effect.fnUntraced(function* (
  kv: Pick<SyncKvStorage, "get">,
  store: R2Bucket,
  pilot: Effect.Success<ReturnType<typeof readPilot>>,
  instruction: typeof HandoverInstruction.cases.Import.Type,
  target: typeof Target.Type,
) {
  const { original } = instruction;
  if (
    currentHandover(kv) !== null ||
    kv.get("state") !== undefined ||
    !samePointer(original, instruction.expected) ||
    !matchesTarget(original, target) ||
    pilot.text !== (yield* encodePointer(original))
  )
    return yield* Effect.fail(conflict());
  const source = Source.make({
    instruction,
    target,
    etag: pilot.etag,
    version: pilot.version,
  });
  yield* marker(source);
  yield* verifyPilot(store, original).pipe(Effect.mapError(conflict));
  // Do not spend a staging slot on a version replaced during verification.
  const latest = yield* readPilot(store);
  if (latest.version !== pilot.version || latest.etag !== pilot.etag)
    return yield* Effect.fail(conflict());
  return source;
});

type ReadHost = Pick<DurableObjectState, "id"> & {
  readonly storage: { readonly kv: Pick<SyncKvStorage, "get" | "list"> };
};

function matchesImport(
  source: typeof Source.Type,
  imports: readonly Staging[],
  applied: typeof Target.Type,
  pending: typeof Target.Type | undefined,
  legacy: typeof Source.Type | undefined,
) {
  if (
    source.instruction.scope !== source.target.scope ||
    !samePointer(source.instruction.original, source.instruction.expected) ||
    !matchesTarget(source.instruction.original, source.target) ||
    ((imports.length || legacy) &&
      !imports.some((stage) => sameStaging(stage, source)))
  )
    return;
  // confirmed() and dispatch both require a create-only manifest for
  // this scope and generation. Operation labels alone are not unique
  // across pilot stagings and the coordinator's own journal.
  const manifests = new Map([[applied.generation, applied]]);
  const agrees = (target: typeof Target.Type) => {
    const prior = manifests.get(target.generation);
    if (prior) return exact(prior, target);
    manifests.set(target.generation, target);
    return true;
  };
  if (!agrees(source.target) || (pending !== undefined && !agrees(pending)))
    return;
  // Every staging needed confirmed() before Pause. advance() cannot
  // rewind desired.json, and a pilot release always increments generation.
  const original = source.instruction.original;
  const labels = new Set([source.target.operation]);
  const pointers = new Map([[original.generation, original]]);
  for (const { instruction, target } of legacy
    ? [legacy, ...imports]
    : imports) {
    if (
      instruction._tag !== "Import" ||
      instruction.scope !== source.target.scope ||
      target.scope !== source.target.scope
    )
      return;
    const pointer = instruction.original;
    const prior = pointers.get(pointer.generation);
    if (
      pointer.generation > original.generation ||
      (prior && !samePointer(prior, pointer)) ||
      !samePointer(pointer, instruction.expected) ||
      !matchesTarget(pointer, target) ||
      !agrees(target)
    )
      return;
    labels.add(target.operation);
    pointers.set(pointer.generation, pointer);
  }
  return { labels, pointers: [...pointers.values()] };
}

// Pause clears the acknowledgement time. A later applied generation
// requires an acknowledgement after Activate. Observe settles that switch
// atomically, even when a later operation has already been reserved.
function switchTimes(
  kv: InspectionStore,
  original: typeof Target.Type,
  history: NonNullable<ReturnType<typeof transitionReceipts>>,
  stages: Iterable<typeof State.Type>,
  now: number,
) {
  const { state, applied, pending, instruction } = history;
  const since = kv.get("appliedAt");
  if (
    applied.scope !== original.scope ||
    applied.generation < original.generation
  )
    return undefined;
  const acknowledged =
    inFlight(state) && state.generation === applied.generation;
  if (
    state._tag !== "idle" &&
    !acknowledged &&
    kv.get(reconcileKey(state)) !== undefined
  )
    return undefined;
  if (applied.generation === original.generation) {
    if (
      since !== undefined ||
      !exact(applied, original) ||
      kv.get(reconcileKey(applied)) !== undefined ||
      !unobserved(kv, applied)
    )
      return;
  } else if (!Schema.is(Schema.Natural)(since) || since > now) return;
  const chronology = journalChronology(
    kv,
    instruction.original,
    state,
    applied,
    since,
    now,
  );
  const journal = inspectJournal(
    kv,
    instruction.original,
    original,
    state,
    applied,
    stages,
    chronology.record,
  );
  if (
    !journal ||
    (journal.count > 0 &&
      !history.receipts.some((step) => step.instruction._tag === "Activate"))
  )
    return;
  return chronology.finish(acknowledged, pending !== undefined);
}

// Receipt reads, a fresh activation and an offline conversion must agree
// on every retained execution. Only old exports may lack signed steps.
function inspectTransfer(
  kv: InspectionStore,
  source: typeof Source.Type,
  history: NonNullable<ReturnType<typeof transitionReceipts>>,
  { imports, transitions }: NonNullable<ReturnType<typeof executionWindows>>,
  now: number,
  mode: "signed" | { readonly staticOrigin: typeof Target.Type | undefined },
) {
  if (!sameInstruction(source.instruction, history.instruction)) return;
  const { receipts, applied } = history;
  let earliest = 0;
  for (const { approval } of imports)
    earliest = Math.max(earliest, approval.approvedAt);
  const legacy = legacySource(kv);
  if (legacy === undefined) return;
  const staging = matchesImport(
    source,
    imports.map(({ approval }) => approval.order),
    applied,
    history.pending,
    legacy ?? undefined,
  );
  if (!staging) return;
  // Only a frozen static conversion can corroborate an otherwise
  // ambiguous acknowledgement. Signed inspection never takes this path.
  const origin = mode === "signed" ? undefined : mode.staticOrigin;
  if (origin) {
    if (!exact(origin, applied)) return;
  } else if (
    applied.generation !== source.target.generation &&
    staging.labels.has(applied.operation)
  )
    return;
  const times = switchTimes(kv, source.target, history, staging.pointers, now);
  if (!times) return;
  const gates: Decision[] = [];
  for (const step of receipts) {
    // Restore captures the last applied target. Earlier transitions used
    // the staged pilot target, even if the coordinator has since advanced.
    const expected =
      step.instruction._tag === "Restore" ? applied : source.target;
    const window = transitions.get(step.instruction._tag);
    if (!window && mode !== "signed") continue;
    if (!window) return;
    gates.push(window);
    const admission = window.approval;
    earliest = Math.max(
      earliest,
      admission.approvedAt,
      step.instruction._tag === "Restore" ? times.restoreAfter : 0,
    );
    if (
      earliest > window.through ||
      !sameInstruction(step.instruction, admission.order.instruction) ||
      !exact(expected, admission.order.target) ||
      !matchesTarget(step.fence.pointer, admission.order.target)
    )
      return;
  }
  if (gates.length !== transitions.size) return;
  return { staging, gates, times, earliest };
}

// Only forward transitions use this preflight. A restored or interrupted
// pilot still has its own recovery checks.
function canAdvance(
  kv: InspectionStore,
  source: typeof Source.Type,
  approval: typeof HandoverApproval.Type,
  session: PolicySnapshot,
  now: number,
) {
  const { instruction, target } = approval.order;
  if (
    hasReservations(kv) ||
    hasReopening(kv) ||
    hasJournal(kv) ||
    !exact(target, source.target)
  )
    return false;
  const { scope } = instruction;
  const pause = instruction._tag === "Pause";
  const saved = executionWindows(
    kv,
    scope,
    now,
    pause ? executionLimits.Pause : executionLimits.Activate,
  );
  const next = decisionWindow(kv, approval, now, approval);
  if (!saved || !next) return false;
  const gates: Decision[] = [];
  if (pause) {
    const legacy = legacySource(kv);
    if (saved.transitions.size || legacy === undefined) return false;
    const staged = matchesImport(
      source,
      saved.imports.map(({ approval }) => approval.order),
      target,
      undefined,
      legacy ?? undefined,
    );
    if (
      !staged ||
      !readyToFence(kv, source.instruction, target, staged.pointers)
    )
      return false;
  } else {
    const history = transitionReceipts(kv, scope);
    if (history?.receipts.length !== 1) return false;
    const audit = inspectTransfer(kv, source, history, saved, now, "signed");
    if (!audit) return false;
    gates.push(...audit.gates);
  }
  gates.push(next);
  return orderedPolicies(
    {
      prefix: gates.map(decisionUse),
      windows: [],
      suffix: [policyUse(session.authority, now)],
    },
    saved.imports,
    gates,
    session,
  );
}

// A private inspection uses a separate CONTROL key. Supplying an old order
// here cannot make it available to the approval or execution handlers.
export const handoverReceipt = Effect.fnUntraced(function* (
  ctx: ReadHost,
  bindings: TrustedBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "reader");
  if (!(yield* emptyInspection(request))) return deny(400);
  const {
    order: { instruction },
    digest,
    recheck,
    scope,
  } = checked;
  if (!Schema.is(ProductionEnvironment)(scope)) return deny();
  if (instruction._tag === "Import") return conflict();
  const { kv } = ctx.storage;
  // Even a single surviving conversion row proves the original history
  // was over the signed inspection limit.
  if (hasReservations(kv)) return conflict();
  const now = yield* Clock.currentTimeMillis;
  const saved = committedApprovals(kv, checked, now);
  const history = transitionReceipts(kv, scope);
  const source = readSource(kv);
  if (!saved || !history || !source) return conflict();
  const audit = inspectTransfer(kv, source, history, saved, now, "signed");
  if (!audit) return conflict();
  const { earliest, times, gates } = audit;
  const { imports, transitions, execution } = saved;
  const { receipts } = history;
  const receipt = receipts.find((step) =>
    sameInstruction(step.instruction, instruction),
  );
  if (!receipt) return conflict();
  const { record: result, decisions } = yield* reopeningRecord(
    kv,
    transitions.get("Restore")?.approval,
    source.version,
    now,
    earliest,
  );
  const restore = transitions.get("Restore");
  const prefix = gates.filter((step) => step !== restore).map(decisionUse);
  const suffix = [
    ...(restore ? [decisionUse(restore)] : []),
    ...decisions.map(decisionUse),
    policyUse(checked.session.authority, now),
  ];
  if (
    !orderedPolicies(
      { prefix, windows: times.windows, suffix },
      imports,
      [...gates, ...decisions],
      checked.session,
    )
  )
    return conflict();
  const superseded = result?._tag === "Superseded";
  const reopening =
    !superseded && instruction._tag === "Restore" ? result : undefined;
  yield* recheck;
  // A pre-approval staging is indistinguishable from a missing execution.
  // Keep the independently checked later receipt available without claiming
  // a complete history.
  const unverified = imports.length === 0;
  return Response.json(
    {
      order: digest,
      approvedAt: execution.approvedAt,
      receipt,
      reopening,
      ...(unverified ? { importExecution: "unverified" } : {}),
      ...(superseded ? { reopeningEvidence: "unverified" } : {}),
    },
    {
      status: unverified || superseded ? 409 : 200,
      headers: { "Cache-Control": "no-store" },
    },
  );
});

export const importStatus = Effect.fnUntraced(function* (
  ctx: ReadHost,
  bindings: TrustedBindings,
  request: Request,
) {
  const {
    order: { instruction, target },
    recheck,
  } = yield* checkedOrder(ctx, bindings, request, "operator");
  if (instruction._tag !== "Import") return conflict();
  if (!(yield* emptyInspection(request))) return deny(400);
  const { kv } = ctx.storage;
  const pilot = yield* readPilot(bindings.STORE);
  if (!(yield* confirmed(bindings, target))) return conflict();
  const source = yield* verifiedSource(
    kv,
    bindings.STORE,
    pilot,
    instruction,
    target,
  );
  const saved = kv.get(backup);
  if (saved !== undefined) {
    const staged = decodeSource(saved);
    if (Option.isNone(staged) || !sameSource(source, staged.value))
      return conflict();
  }
  yield* recheck;
  return Response.json(
    { staged: saved !== undefined },
    { headers: { "Cache-Control": "no-store" } },
  );
});

export const migrate = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const {
    scope,
    digest,
    instruction,
    target,
    session,
    approval: proposed,
    recheck,
  } = yield* approvedOrder(ctx, bindings, request);
  const pilot = yield* readPilot(bindings.STORE);
  if (instruction._tag === "Import") {
    if (!(yield* confirmed(bindings, target))) return conflict();
    const source = yield* verifiedSource(
      kv,
      bindings.STORE,
      pilot,
      instruction,
      target,
    );
    const { approval, validNow } = yield* recheck;
    // Import is a comparison, never a grant. One approval stages one source. A
    // fresh approval can replace it until its exact version has been fenced.
    const staged = readSource(kv);
    if (!staged || !sameSource(staged, source)) {
      const history = stagingLabels(kv, scope, source, "Pause", approval);
      if (!history) return conflict();
      const committed = storage.transactionSync(() => {
        if (!validNow()) return false;
        if (history.preserve) kv.put(legacyKey, history.preserve);
        kv.put(backup, source);
        recordExecution(kv, approval);
        return true;
      });
      if (!committed) return deny();
    }
    return Response.json(
      { writer: "pilot", epoch: 1, pointer: instruction.original },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const before = currentHandover(kv);
  const applied = kv.get("applied");
  const source = readSource(kv);
  if (!source) return conflict();
  const expectedMarker = yield* marker(source);
  const paused = pilot.text === expectedMarker;
  // A completed order returns its receipt even after a newer release. Pause and
  // Activate need the intact fence.
  if (instruction._tag !== "Restore" && paused && executedBy(kv, digest)) {
    yield* recheck;
    return savedHandover(kv, instruction) ?? conflict();
  }
  // Restore needs proof that this order reopened a pilot that is still open.
  if (
    instruction._tag === "Restore" &&
    before?.epoch === instruction.epoch + 1
  ) {
    const found = yield* findReopening(kv, pilot, before.pointer);
    if (found?.approval.digest === digest) {
      if (!found.unchanged && !found.published) return conflict();
      const { validNow } = yield* recheck;
      if (!confirmReopening(storage, found.approval, validNow)) return deny();
      return savedHandover(kv, instruction) ?? conflict();
    }
  }
  const advancing =
    (instruction._tag === "Activate" && before?.epoch === instruction.epoch) ||
    (instruction._tag === "Pause" && before === null && !paused);
  if (
    advancing &&
    !canAdvance(kv, source, proposed, session, yield* Clock.currentTimeMillis)
  )
    return conflict();
  if (!(yield* confirmed(bindings, target))) return conflict();
  if (instruction._tag === "Pause" && before === null) {
    if (
      instruction.epoch !== 1 ||
      !exact(target, source.target) ||
      kv.get("state") !== undefined
    )
      return conflict();
    yield* verifyPilot(bindings.STORE, source.instruction.original).pipe(
      Effect.mapError(conflict),
    );
    // Fence the pilot first. A lost comparison leaves it authoritative and
    // a lost reply can resume with this exact marker after a restart.
    if (!paused) {
      const latest = yield* readPilot(bindings.STORE);
      if (
        latest.version !== source.version ||
        latest.etag !== source.etag ||
        pilot.version !== source.version ||
        pilot.etag !== source.etag ||
        !sameDecision(proposed, (yield* recheck).approval)
      )
        return conflict();
      const saved = yield* Effect.tryPromise({
        try: () =>
          bindings.STORE.put(key, expectedMarker, {
            onlyIf: { etagMatches: source.etag },
          }),
        catch: conflict,
      });
      if (!saved) return conflict();
    }
    const { approval, validNow } = yield* recheck;
    return yield* Effect.try({
      try: () =>
        storage.transactionSync(() => {
          if (!validNow()) return deny();
          if (!handover(kv, source.instruction).ok) throw conflict();
          kv.put("applied", target);
          kv.delete("appliedAt");
          const result = handover(kv, instruction);
          if (!result.ok) throw conflict();
          recordExecution(kv, approval);
          return result;
        }),
      catch: conflict,
    });
  }
  if (!before || !Schema.is(Target)(applied) || !exact(applied, target))
    return conflict();
  const candidate = idlePointer(kv, scope);
  if (!candidate) return conflict();
  yield* verifyPilot(bindings.STORE, candidate).pipe(Effect.mapError(conflict));
  if (instruction._tag !== "Restore" && !paused) return conflict();
  if (instruction._tag === "Restore" && !paused && before.writer !== "pilot")
    return conflict();

  // Close the SQLite gate first. On interruption the same instruction can
  // finish the conditional write, with both sides refusing new releases.
  const { approval, validNow } = yield* recheck;
  if (advancing && !sameDecision(proposed, approval)) return conflict();
  const now = yield* Clock.currentTimeMillis;
  const response = storage.transactionSync(() => {
    if (
      instruction._tag === "Restore" &&
      before.epoch === instruction.epoch &&
      !reopeningSequence(kv, approval, now)?.valid(session)
    )
      return conflict();
    const latest = idlePointer(kv, scope);
    const serving = kv.get("applied");
    if (
      !latest ||
      !samePointer(latest, candidate) ||
      !Schema.is(Target)(serving) ||
      !exact(serving, target)
    )
      return conflict();
    if (!validNow()) return deny();
    const result = handover(kv, instruction);
    // A repeat that only reads the receipt has executed nothing.
    if (result.ok && currentHandover(kv)?.epoch !== before.epoch)
      recordExecution(kv, approval);
    return result;
  });
  if (!response.ok || instruction._tag !== "Restore") return response;
  const after = currentHandover(kv);
  if (!after || after.epoch !== instruction.epoch + 1) return conflict();
  // Another order may have reopened the pilot. This one can read that result.
  const found = yield* findReopening(kv, pilot, after.pointer);
  if (found) {
    if (!found.unchanged) return conflict();
    if (!confirmReopening(storage, found.approval, validNow)) return deny();
    return response;
  }
  if (!paused) return conflict();
  const admitted = yield* recheck;
  yield* reopenPilot(storage, bindings.STORE, pilot, after.pointer, admitted);
  return response;
});
