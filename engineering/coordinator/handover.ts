import { Option, Schema } from "effect";

import { State, initialState } from "../../src/release/index.ts";
import { journalChronology, unobserved } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  Environment,
  Generation,
  ReleaseId,
  inFlight,
  Scope,
} from "./environment.ts";
import { Epoch } from "./handover-order.ts";
import {
  type RollbackRecoveryReceipt,
  rollbackRecovery,
  inspectJournal,
  reconcileKey,
  linkedJournalEvidence,
} from "./journal.ts";
import { possibleSnapshot, proofBindings, snapshot } from "./snapshot.ts";
import { execution, seed } from "./worker.ts";

export { Epoch } from "./handover-order.ts";
const Writer = Schema.Literals(["pilot", "coordinator"]);
export const HandoverPermit = Schema.Struct({
  scope: Scope,
  writer: Writer,
  epoch: Epoch,
});
const transition = { scope: Scope, epoch: Epoch };
export const HandoverInstruction = Schema.TaggedUnion({
  Import: { scope: Scope, original: State, expected: State },
  Pause: transition,
  Activate: transition,
  Restore: transition,
});

export const ImportSource = Schema.Struct({
  instruction: HandoverInstruction.cases.Import,
  target: Target,
  etag: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});

const Fence = Schema.Struct({
  scope: Scope,
  epoch: Epoch,
  phase: Schema.Literals(["imported", "paused", "active", "restored"]),
  pointer: State,
});
const Receipt = Schema.Struct({
  instruction: HandoverInstruction,
  fence: Fence,
});
const model = Environment.definition.state;
const sameSnapshot = Schema.toEquivalence(Schema.toEncoded(model));
const samePointer = Schema.toEquivalence(State);
export const sameInstruction = Schema.toEquivalence(HandoverInstruction);
const decodeFence = Schema.decodeUnknownOption(Fence, {
  onExcessProperty: "error",
});
const decodeReceipt = Schema.decodeUnknownOption(Receipt, {
  onExcessProperty: "error",
});
const decodePointer = Schema.decodeUnknownOption(State, {
  onExcessProperty: "error",
});
const fenceKey = "handover:fence";
type Store = Parameters<typeof seed>[0];

function readFence(kv: Pick<Store, "get">) {
  const saved = kv.get(fenceKey);
  return saved === undefined ? null : Option.getOrUndefined(decodeFence(saved));
}

function view({ scope, epoch, phase, pointer }: typeof Fence.Type) {
  const writer: typeof Writer.Type | "paused" =
    phase === "paused"
      ? "paused"
      : phase === "active"
        ? "coordinator"
        : "pilot";
  return { scope, epoch, writer, pointer };
}

export function currentHandover(kv: Pick<Store, "get">) {
  const fence = readFence(kv);
  return fence ? view(fence) : fence;
}

// Every simulated writer checks this inside the same Durable Object gate as its writes.
export function permits(
  kv: Pick<Store, "get">,
  permit: typeof HandoverPermit.Type,
) {
  const current = currentHandover(kv);
  return (
    current?.scope === permit.scope &&
    current.writer === permit.writer &&
    current.epoch === permit.epoch
  );
}

function reply(fence: typeof Fence.Type) {
  const { epoch, writer, pointer } = view(fence);
  return Response.json(
    { epoch, writer, pointer },
    { headers: { "Cache-Control": "no-store" } },
  );
}

const conflict = () =>
  new Response(null, { status: 409, headers: { "Cache-Control": "no-store" } });

// The signed host independently confirms the desired pointer and serving target
// while holding the same concurrency gate used by Deliver and Observe.
export function idlePointer(kv: Pick<Store, "get">, scope: typeof Scope.Type) {
  const state = kv.get("state");
  const applied = kv.get("applied");
  const original = decodePointer(kv.get("original"));
  if (
    !Schema.is(model)(state) ||
    state._tag !== "idle" ||
    state.failed ||
    state.staticScope !== scope ||
    kv.get("pending") !== undefined ||
    !Schema.is(Target)(applied) ||
    applied.scope !== scope ||
    applied.generation !== state.generation ||
    applied.plan.release !== state.live ||
    applied.plan.evidence !== state.liveEvidence ||
    Option.isNone(original)
  )
    return undefined;

  // Keep the entire imported snapshot if no release has advanced. The model
  // may omit a historical previous release that has no retained evidence.
  if (state.generation <= original.value.generation) {
    return sameSnapshot(state, snapshot(scope, original.value))
      ? original.value
      : undefined;
  }
  if (!state.liveEvidence) return undefined;
  return Option.getOrUndefined(
    decodePointer({
      generation: state.generation,
      current: state.live,
      currentEvidence: state.liveEvidence,
      previous: state.previous?.release ?? null,
      ...(state.previous ? { previousEvidence: state.previous.evidence } : {}),
    }),
  );
}

function changePhase(
  phase: typeof Fence.Type.phase,
  action: Exclude<(typeof HandoverInstruction.Type)["_tag"], "Import">,
) {
  if (phase === "imported" && action === "Pause") return "paused";
  if (phase === "paused" && action === "Activate") return "active";
  if ((phase === "active" || phase === "paused") && action === "Restore")
    return "restored";
  return undefined;
}

const receiptPrefix = "handover:receipt:";
const receiptKey = (slot: "import" | typeof Epoch.Type) => receiptPrefix + slot;
const receiptSlot = (instruction: typeof HandoverInstruction.Type) =>
  receiptKey(instruction._tag === "Import" ? "import" : instruction.epoch);

const sameFence = Schema.toEquivalence(Fence);
function follows(
  before: typeof Fence.Type,
  { instruction, fence }: typeof Receipt.Type,
) {
  if (
    instruction._tag === "Import" ||
    instruction.scope !== before.scope ||
    fence.scope !== before.scope ||
    instruction.epoch !== before.epoch ||
    fence.epoch !== before.epoch + 1 ||
    fence.phase !== changePhase(before.phase, instruction._tag)
  )
    return false;
  // Only an active coordinator could have advanced the release.
  return (
    samePointer(before.pointer, fence.pointer) ||
    (before.phase === "active" &&
      fence.pointer.generation > before.pointer.generation)
  );
}

export interface InspectionStore {
  get(key: string): unknown;
  list(options: {
    prefix: string;
    limit: number;
    startAfter?: string;
  }): Iterable<[string, unknown]>;
}

const emptySeed = (kv: Pick<Store, "get">) =>
  ["original", "state", "count", "applied", "pending"].every(
    (key) => kv.get(key) === undefined,
  );

// Check the state that Import will seed and Activate must read before
// making the external pilot fence durable.
export function readyToFence(
  kv: InspectionStore,
  { scope, original }: typeof HandoverInstruction.cases.Import.Type,
  target: typeof Target.Type,
  stages: Iterable<typeof State.Type>,
) {
  const initial = Schema.decodeOption(model)(snapshot(scope, original));
  return (
    emptySeed(kv) &&
    kv.get("dispatch") === undefined &&
    kv.get("appliedAt") === undefined &&
    Array.from(kv.list({ prefix: receiptPrefix, limit: 1 })).length === 0 &&
    Option.isSome(initial) &&
    possibleSnapshot(original, initial.value, target) &&
    proofBindings(original, stages, initial.value) !== undefined
  );
}

const sameTarget = Schema.toEquivalence(Target);
// Inspect the exact stored variant before deciding which admission
// checks apply. An idle record must not carry reservation fields.
const Coordinator = Schema.Struct({
  state: model,
  applied: Target,
  pending: Schema.UndefinedOr(Target),
});
const decodeCoordinator = Schema.decodeUnknownOption(Coordinator, {
  onExcessProperty: "error",
});

// An active gate can have a reservation, an unacknowledged switch or a
// failed observation. Its imported fence need not be the serving target.
function activeState(
  { scope, pointer }: typeof Fence.Type,
  { state, applied, pending }: typeof Coordinator.Type,
) {
  if (
    state.staticScope !== scope ||
    (state._tag !== "idle" && state.scope !== scope) ||
    applied.scope !== scope ||
    applied.generation < pointer.generation
  )
    return false;

  if (inFlight(state)) {
    const target = execution(state);
    if (sameTarget(target, applied)) return pending === undefined;
    if (
      state.generation !== applied.generation + 1 ||
      (pending !== undefined && !sameTarget(target, pending))
    )
      return false;
  } else if (pending !== undefined || state.generation !== applied.generation)
    return false;

  // A failed observation keeps the previous verified release in state.
  return state.failed
    ? applied.generation > pointer.generation
    : state.live === applied.plan.release &&
        state.liveEvidence === applied.plan.evidence;
}

// Four slots at most. Fetch a fifth to catch truncation and account for
// every key, including gaps and orphan receipts outside the legal range.
export function transitionReceipts(
  kv: InspectionStore,
  expectedScope: typeof Scope.Type,
) {
  const current = readFence(kv);
  const slots = new Map(kv.list({ prefix: receiptPrefix, limit: 5 }));
  const start = Option.getOrUndefined(
    decodeReceipt(slots.get(receiptKey("import"))),
  );
  if (
    !current ||
    start?.instruction._tag !== "Import" ||
    kv.get("dispatch") !== true
  )
    return undefined;
  const { scope, original, expected } = start.instruction;
  let previous = start.fence;
  const imported = Option.getOrUndefined(decodePointer(kv.get("original")));
  if (
    scope !== expectedScope ||
    !imported ||
    !samePointer(imported, original) ||
    previous.scope !== scope ||
    previous.phase !== "imported" ||
    previous.epoch !== 1 ||
    original.current === null ||
    !samePointer(original, expected) ||
    !samePointer(previous.pointer, original)
  )
    return undefined;
  const receipts: (typeof Receipt.Type)[] = [];
  for (const epoch of [1, 2, 3]) {
    const saved = slots.get(receiptKey(Epoch.make(epoch)));
    if (saved === undefined) continue;
    const receipt = Option.getOrUndefined(decodeReceipt(saved));
    if (!receipt || previous.epoch !== epoch || !follows(previous, receipt))
      return undefined;
    receipts.push(receipt);
    previous = receipt.fence;
  }
  if (slots.size !== receipts.length + 1 || !sameFence(previous, current))
    return undefined;
  const coordinator = Option.getOrUndefined(
    decodeCoordinator({
      state: kv.get("state"),
      applied: kv.get("applied"),
      pending: kv.get("pending"),
    }),
  );
  if (
    !coordinator ||
    !possibleSnapshot(original, coordinator.state, coordinator.applied)
  )
    return undefined;
  // A paused or restored gate freezes the coordinator. Compare even the
  // previous release and its evidence against the saved coordinator state.
  if (current.phase === "active") {
    if (!activeState(current, coordinator)) return undefined;
  } else {
    const pointer = idlePointer(kv, scope);
    if (!pointer || !samePointer(pointer, current.pointer)) return undefined;
  }
  return { instruction: start.instruction, receipts, ...coordinator };
}

// Reads the receipt of an accepted instruction. It cannot start a transition.
export function savedHandover(
  kv: Pick<Store, "get">,
  instruction: typeof HandoverInstruction.Type,
) {
  const saved = kv.get(receiptSlot(instruction));
  if (saved === undefined) return undefined;
  const receipt = decodeReceipt(saved);
  return readFence(kv) &&
    Option.isSome(receipt) &&
    sameInstruction(instruction, receipt.value.instruction)
    ? reply(receipt.value.fence)
    : conflict();
}

// Called only by the owning object, in storage.transactionSync and under its
// concurrency gate. Accepted receipts have one slot per source epoch and stay
// available for retries. Replaying a receipt never changes the current fence.
export function handover(
  kv: Store,
  instruction: typeof HandoverInstruction.Type,
) {
  const before = readFence(kv);
  if (before === undefined || (before && before.scope !== instruction.scope))
    return conflict();
  const { scope } = instruction;
  const saved = savedHandover(kv, instruction);
  if (saved) return saved;

  let fence: typeof Fence.Type;
  if (instruction._tag === "Import") {
    const { original, expected } = instruction;
    if (
      before !== null ||
      original.current === null ||
      !samePointer(original, expected) ||
      !emptySeed(kv)
    )
      return conflict();
    if (!seed(kv, scope, original, true).ok) return conflict();
    fence = Fence.make({
      scope,
      epoch: Epoch.make(1),
      phase: "imported",
      pointer: original,
    });
  } else {
    if (
      before === null ||
      before.epoch !== instruction.epoch ||
      before.epoch === Number.MAX_SAFE_INTEGER
    )
      return conflict();
    const phase = changePhase(before.phase, instruction._tag);
    if (!phase) return conflict();
    const pointer = idlePointer(kv, scope);
    if (
      !pointer ||
      (before.phase !== "active" && !samePointer(before.pointer, pointer))
    )
      return conflict();
    fence = Fence.make({
      scope,
      phase,
      epoch: Epoch.make(before.epoch + 1),
      pointer,
    });
  }
  kv.put(fenceKey, fence);
  kv.put(receiptSlot(instruction), Receipt.make({ instruction, fence }));
  return reply(fence);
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
  if (!linkedJournalEvidence(kv)) return;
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
      !sameTarget(applied, original) ||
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

export const legacyKey = "migration:legacy-source";
export const decodeSource = Schema.decodeUnknownOption(ImportSource, {
  onExcessProperty: "error",
});
// Only the first delivery starts empty. A pilot has no coordinator
// acknowledgement, so require its exact imported target instead.
const decodeAppliedTarget = Schema.decodeUnknownOption(Schema.NullOr(Target), {
  onExcessProperty: "error",
});
const decodeModel = Schema.decodeUnknownOption(model, {
  onExcessProperty: "error",
});

// Rebuild both the live and rollback slots. A matching last execution
// alone cannot establish what an observation would move into rollback.
export function switchJournal(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  through: number,
) {
  const state = Option.getOrUndefined(decodeModel(kv.get("state")));
  const applied = Option.getOrUndefined(decodeAppliedTarget(kv.get("applied")));
  const original = Option.getOrUndefined(decodePointer(kv.get("original")));
  const raw = kv.get("migration:source");
  const source = Option.getOrUndefined(decodeSource(raw));
  if (
    !state ||
    state.staticScope !== scope ||
    applied === undefined ||
    !original ||
    kv.get("dispatch") !== true ||
    !linkedJournalEvidence(kv)
  )
    return;
  if (raw === undefined) {
    if (!samePointer(original, initialState)) return;
  } else if (
    !source ||
    !applied ||
    source.instruction.scope !== scope ||
    !samePointer(original, source.instruction.original) ||
    !samePointer(original, source.instruction.expected) ||
    !matchesTarget(original, source.target)
  )
    return;
  const since = kv.get("appliedAt");
  const acknowledged =
    inFlight(state) && state.generation === applied?.generation;
  if (
    !acknowledged &&
    state._tag !== "idle" &&
    kv.get(reconcileKey(state)) !== undefined
  )
    return;
  if (!applied || source?.target.generation === applied.generation) {
    if (
      since !== undefined ||
      (applied &&
        (!unobserved(kv, applied) ||
          kv.get(reconcileKey(applied)) !== undefined))
    )
      return;
  } else if (!Schema.is(Schema.Natural)(since) || since > through) return;
  const chronology = journalChronology(
    kv,
    original,
    state,
    applied,
    since,
    through,
  );
  const journal = inspectJournal(
    kv,
    original,
    source?.target ?? null,
    state,
    applied,
    source ? [original] : [],
    chronology.record,
  );
  if (
    !journal ||
    !chronology.finish(acknowledged, kv.get("pending") !== undefined)
  )
    return;
  return { applied, acknowledged };
}

export function afterPredecessor(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  generation: typeof Generation.Type,
  through: number,
  claim?: typeof RollbackRecoveryReceipt.Type,
) {
  if (claim && claim.recordedAt > through) return false;
  const prior = switchJournal(kv, scope, through);
  if (!prior || prior.acknowledged) return false;
  if (!prior.applied) return generation === 0;
  if (prior.applied.generation !== generation) return false;
  // A legacy in-flight rollback can reuse the imported pilot label.
  return (
    kv.get("appliedAt") !== undefined ||
    claim?.target.operation === prior.applied.operation ||
    rollbackRecovery(kv, prior.applied) === undefined
  );
}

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

export type Staging = {
  readonly instruction: typeof HandoverInstruction.Type;
  readonly target: typeof Target.Type;
};

export const sameStaging = (a: Staging, b: Staging) =>
  sameInstruction(a.instruction, b.instruction) &&
  sameTarget(a.target, b.target);

// A source superseded before execution rows existed can reserve a label,
// but can never count as an approval or establish authority.
export function legacySource(kv: Pick<InspectionStore, "get">) {
  const raw = kv.get(legacyKey);
  return raw === undefined ? null : Option.getOrUndefined(decodeSource(raw));
}

export function matchesImport(
  source: typeof ImportSource.Type,
  imports: readonly Staging[],
  applied: typeof Target.Type,
  pending: typeof Target.Type | undefined,
  legacy: typeof ImportSource.Type | undefined,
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
    if (prior) return sameTarget(prior, target);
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

// Inspect only the staged order and its time window. The caller retains
// the full approval for the independent policy checks.
type TransferWindow = {
  readonly approval: { readonly order: Staging; readonly approvedAt: number };
  readonly through: number;
};

// Receipt reads, a fresh activation, Restore and offline conversion must
// agree on every retained execution. Legacy receipts can lack signed steps.
export function inspectTransfer<Decision extends TransferWindow>(
  kv: InspectionStore,
  source: typeof ImportSource.Type,
  history: NonNullable<ReturnType<typeof transitionReceipts>>,
  {
    imports,
    transitions,
  }: {
    readonly imports: readonly Decision[];
    readonly transitions: ReadonlyMap<
      typeof HandoverInstruction.Type._tag,
      Decision
    >;
  },
  now: number,
  mode:
    | "signed"
    | "restore"
    | { readonly staticOrigin: typeof Target.Type | undefined },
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
  const origin = typeof mode === "object" ? mode.staticOrigin : undefined;
  if (origin) {
    if (!sameTarget(origin, applied)) return;
  } else if (
    mode !== "restore" &&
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
      !sameTarget(expected, admission.order.target) ||
      !matchesTarget(step.fence.pointer, admission.order.target)
    )
      return;
  }
  if (gates.length !== transitions.size) return;
  return { staging, gates, times, earliest };
}
