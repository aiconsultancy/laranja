import { Option, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { journalChronology, unobserved } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment, inFlight, Scope } from "./environment.ts";
import { Epoch } from "./handover-order.ts";
import { inspectJournal, reconcileKey } from "./journal.ts";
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
const sameInstruction = Schema.toEquivalence(HandoverInstruction);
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
export function switchTimes(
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
