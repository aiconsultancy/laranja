import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { encodeFence, fenceMaxSize, State } from "../../src/release/index.ts";
import { deny, policyUse } from "./authority.ts";
import { Target } from "./delivery.ts";
import { inFlight, Scope, type Generation } from "./environment.ts";
import { checkedOrder } from "./handover-access.ts";
import {
  approvedOrder,
  reopeningEvidence,
  recordApproval,
  reopeningKey,
  committedApprovals,
  decisionWindow,
  executedBy,
  executionWindows,
  hasApprovals,
  hasExecutions,
  receiptExecutionLimit,
  sameDecision,
  recordExecution,
  reopeningSequence,
  orderedPolicies,
  decisionUse,
  type Decision,
  type HandoverApproval,
  type PolicySnapshot,
} from "./handover-approval.ts";
import { emptyInspection, ImportStatus } from "./handover-order.ts";
import {
  currentHandover,
  hasReceipts,
  ImportSource as Source,
  Epoch,
  handover,
  idlePointer,
  type InspectionStore,
  HandoverInstruction,
  permits,
  readyToFence,
  unseededPilot,
  savedHandover,
  transitionReceipts,
  transitionChain,
  directTimeline,
  inspectTransfer,
  matchesImport,
  matchesTarget,
  legacySource,
  legacyKey,
  sameInstruction,
  decodeSource,
} from "./handover.ts";
import {
  stagingLabels,
  executionLimits,
  signedStaging,
  intactStaging,
  stagingKey,
  importIndexKey,
  readSource,
  importSourceKey,
  ImportInventoryDigest,
  inventoryDigest,
  matchesImports,
} from "./import-custody.ts";
import { inspectionOrder } from "./import-inspection.ts";
import {
  hasJournal,
  recoveryHoldKey,
  rollbackRecovery,
  type RollbackRecoveryReceipt,
} from "./journal.ts";
import { verifyPilot } from "./proof.ts";
import {
  confirmReopening,
  findReopening,
  hasReopening,
  reopenPilot,
  reopeningRecord,
} from "./reopening.ts";
import { recordClose } from "./restore-close.ts";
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
export const reservationKey = "migration:reservations";
const reserved = reservationKey + ":";
const hasReservations = (kv: InspectionStore) =>
  kv.get(reservationKey) !== undefined ||
  Array.from(kv.list({ prefix: reserved, limit: 1 })).length > 0;
export const hasImport = (kv: InspectionStore) =>
  kv.get(importSourceKey) !== undefined ||
  kv.get(stagingKey) !== undefined ||
  kv.get(importIndexKey) !== undefined ||
  kv.get(legacyKey) !== undefined ||
  hasReservations(kv);
export const canSeed = (kv: SyncKvStorage, bindings: TrustedBindings) =>
  bindings.HANDOVER === undefined &&
  Array.from(kv.list({ limit: 1 })).length === 0;
const maxPilotPointerSize = 64 * 1024;
const sameSource = Schema.toEquivalence(Source);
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

// Even a legacy Restore without the closing digest leaves an execution
// or a transition receipt. Neither can belong to a direct environment.
const directWriter = (kv: InspectionStore) =>
  currentHandover(kv) === null &&
  !hasImport(kv) &&
  !hasReopening(kv) &&
  !hasReceipts(kv) &&
  !hasExecutions(kv);

const checkFence = Effect.fnUntraced(function* (
  store: R2Bucket,
  expected: string,
  version?: string,
) {
  const pilot = yield* readPilot(store, fenceMaxSize);
  if (
    pilot.text !== expected ||
    pilot.stamp !== undefined ||
    (version !== undefined && pilot.version !== version)
  )
    return yield* Effect.fail(conflict());
});

// The pilot write path requires an ordinary State. Its serving path can read
// the imported snapshot from this marker while the writer remains fenced.
export const checkWriter = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  bindings: TrustedBindings,
  request: Request,
  scope: typeof Scope.Type,
) {
  if (bindings.HANDOVER === undefined && directWriter(kv)) {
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
  const chain = transitionChain(kv, scope);
  if (
    !chain ||
    bindings.HANDOVER !== scope ||
    !source ||
    !sameInstruction(source.instruction, chain.instruction) ||
    Option.isNone(epoch) ||
    !permits(kv, { scope, epoch: epoch.value, writer: "coordinator" })
  )
    return yield* Effect.fail(conflict());
  yield* checkFence(bindings.STORE, yield* marker(source));
});

// A signed switch must preserve the same route back to the pilot as
// Restore. Replay all retained decisions, including superseded stagings,
// without requiring signatures that predate the approval protocol.
function importedTimeline(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  through: number,
) {
  const source = readSource(kv);
  const history = transitionReceipts(kv, scope);
  if (!source || !history || currentHandover(kv)?.writer !== "coordinator")
    return;
  const saved = executionWindows(kv, scope, through, "all");
  if (!saved) return;
  const audit = inspectTransfer(kv, source, history, saved, through, "restore");
  if (!audit) return;
  return {
    applied: history.applied,
    labels: audit.staging.labels,
    ...audit.times,
    gates: audit.gates,
    imports: saved.imports,
  };
}

export function switchJournal(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  through: number,
  policy: PolicySnapshot,
) {
  // Only a closed gate can have a Restore order, attempts or confirmation.
  if (hasReopening(kv)) return;
  const result =
    kv.get(importSourceKey) === undefined
      ? directWriter(kv) && directTimeline(kv, scope, through)
      : importedTimeline(kv, scope, through);
  if (
    result &&
    orderedPolicies(
      {
        prefix: result.gates.map(decisionUse),
        windows: result.windows,
        suffix: [policyUse(policy.authority, through)],
      },
      result.imports,
      result.gates,
      policy,
    )
  )
    return result;
  return undefined;
}

export function afterPredecessor(
  kv: InspectionStore,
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
  if (prior.applied.generation !== generation) return false;
  // A legacy in-flight rollback can reuse the imported pilot label.
  return (
    kv.get("appliedAt") !== undefined ||
    claim?.target.operation === prior.applied.operation ||
    rollbackRecovery(kv, prior.applied) === undefined
  );
}

export { matchesTarget } from "./handover.ts";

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
  Schema.Struct({
    digest: FrozenImportDigest,
    binding: Binding,
    inventory: ImportInventoryDigest,
  }),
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
    kv.get(importIndexKey) !== undefined ||
    hasReopening(kv) ||
    kv.get(recoveryHoldKey) !== undefined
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
  return {
    binding,
    labels: audit.staging.labels,
    inventory: inventoryDigest(saved.imports),
  };
}

export function importedOperations(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  // Only a previously verified frozen index needs no live policy.
  check?: { now: number; policy: PolicySnapshot },
) {
  if (hasReopening(kv)) return;
  if (kv.get(importSourceKey) === undefined)
    return directWriter(kv) ? new Set<Operation>() : undefined;
  const binding = activeImport(kv, scope);
  if (!binding) return;
  const saved = kv.get(reservationKey);
  if (saved === undefined)
    return !check || hasReservations(kv)
      ? undefined
      : stagingLabels(
          kv,
          scope,
          binding.source,
          "Active",
          check.now,
          check.policy,
        )?.labels;
  const index = Option.getOrUndefined(header(saved));
  if (
    kv.get(importIndexKey) !== undefined ||
    !index ||
    !sameBinding(index.binding, binding)
  )
    return;
  // Two exports with the same source and epoch may retain different
  // stagings. Replay once, then require agreement for every live probe.
  const replay = check && switchJournal(kv, scope, check.now, check.policy);
  const labels = replay && "labels" in replay ? replay.labels : undefined;
  if (
    check &&
    (!labels || !replay || inventoryDigest(replay.imports) !== index.inventory)
  )
    return;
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
        const occupied = row.next === label;
        if (labels && labels.has(label) !== occupied) return;
        return occupied;
      }
      return undefined;
    },
  };
}

const verifiedSource = Effect.fnUntraced(function* (
  kv: Pick<SyncKvStorage, "get">,
  bindings: TrustedBindings,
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
  yield* verifyPilot(bindings.STORE, original).pipe(Effect.mapError(conflict));
  if (!(yield* confirmed(bindings, target)))
    return yield* Effect.fail(conflict());
  return source;
});

const checkPilot = Effect.fnUntraced(function* (
  store: R2Bucket,
  pilot: Effect.Success<ReturnType<typeof readPilot>>,
) {
  const latest = yield* readPilot(store);
  if (latest.version !== pilot.version || latest.etag !== pilot.etag)
    return yield* Effect.fail(conflict());
});

type ReadHost = Pick<DurableObjectState, "id"> & {
  readonly storage: { readonly kv: Pick<SyncKvStorage, "get" | "list"> };
};

// An interrupted Pause can still record its gate with a damaged
// reservation index so the operator can Restore. Check every execution.
function canAdvance(
  kv: InspectionStore,
  source: typeof Source.Type,
  approval: typeof HandoverApproval.Type,
  session: PolicySnapshot,
  now: number,
  fenced: boolean,
) {
  const { instruction, target } = approval.order;
  if (
    (!(fenced && instruction._tag === "Pause") && hasReservations(kv)) ||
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
  // Once R2 has been fenced, finishing Pause preserves the Restore path.
  if (
    !saved ||
    !next ||
    (!(fenced && pause) && !matchesImports(kv, saved.imports))
  )
    return false;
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
  const timeline = {
    prefix: gates.map(decisionUse),
    windows: [],
    suffix: [policyUse(session.authority, now)],
  };
  return (
    orderedPolicies(timeline, saved.imports, gates, session) &&
    ((fenced && pause) ||
      intactStaging(kv, source, session, {
        imports: saved.imports,
        timeline,
        transitions: gates,
      }))
  );
}

// Inspection and approval compare the same R2 evidence as a retry.
// Neither may confirm a pending attempt.
const checkReopening = Effect.fnUntraced(function* (
  kv: InspectionStore,
  store: R2Bucket,
  pointer: typeof State.Type,
) {
  const source = readSource(kv);
  if (!source) return yield* Effect.fail(conflict());
  const found = yield* findReopening(
    kv,
    yield* readPilot(store),
    pointer,
    yield* marker(source),
  );
  if (
    kv.get(reopeningKey) !== undefined &&
    (!found || (!found.unchanged && !found.published))
  )
    return yield* Effect.fail(conflict());
});

export const approveOrder = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "approver");
  const { kv } = ctx.storage;
  const evidence =
    checked.order.instruction._tag === "Restore"
      ? reopeningEvidence(kv)
      : undefined;
  const gate = evidence && currentHandover(kv);
  if (gate?.writer === "pilot" && gate.epoch > 1)
    yield* checkReopening(kv, bindings.STORE, gate.pointer);
  return yield* recordApproval(ctx.storage, checked, evidence);
});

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
  const timeline = { prefix, windows: times.windows, suffix };
  const steps = [...gates, ...decisions];
  if (!orderedPolicies(timeline, imports, steps, checked.session))
    return conflict();
  const superseded = result?._tag === "Superseded";
  const reopening =
    !superseded && instruction._tag === "Restore" ? result : undefined;
  if (instruction._tag === "Restore" && result)
    yield* checkReopening(kv, bindings.STORE, receipt.fence.pointer);
  yield* recheck;
  // A pre-approval staging is indistinguishable from a missing execution.
  // Keep old receipts inspectable. A surviving index that contradicts
  // the retained executions proves the signed history is incomplete.
  const unverified =
    imports.length === 0 ||
    !intactStaging(kv, source, checked.session, {
      imports,
      timeline,
      transitions: steps,
    }) ||
    (kv.get(importIndexKey) !== undefined && !matchesImports(kv, imports));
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
  const { order, inspectionDigest, recheck, policy } = yield* inspectionOrder(
    ctx,
    bindings,
    request,
  );
  const { instruction, target } = order;
  if (instruction._tag !== "Import") return conflict();
  if (!(yield* emptyInspection(request))) return deny(400);
  const { kv } = ctx.storage;
  const pilot = yield* readPilot(bindings.STORE);
  // A Restore stamp survives even if SQLite rolls back past the handover.
  if (pilot.stamp !== undefined) return conflict();
  if (!(yield* confirmed(bindings, target))) return conflict();
  const source = yield* verifiedSource(
    kv,
    bindings,
    pilot,
    instruction,
    target,
  );
  const saved = kv.get(importSourceKey);
  if (saved !== undefined) {
    const staged = decodeSource(saved);
    if (Option.isNone(staged) || !sameSource(source, staged.value))
      return conflict();
  }
  // No dispatch can be attributed to an unsigned pilot comparison.
  // Never use that compatibility case for a signed history or order.
  if (
    !unseededPilot(kv) ||
    hasJournal(kv) ||
    hasReopening(kv) ||
    hasReservations(kv)
  )
    return conflict();
  if (saved === undefined || !order.approval) {
    if (
      hasExecutions(kv) ||
      (!order.approval && hasApprovals(kv)) ||
      kv.get(stagingKey) !== undefined ||
      kv.get(importIndexKey) !== undefined ||
      kv.get(legacyKey) !== undefined
    )
      return conflict();
  } else if (
    !signedStaging(
      kv,
      source,
      order,
      inspectionDigest,
      policy,
      yield* Clock.currentTimeMillis,
    )
  )
    return conflict();
  yield* checkPilot(bindings.STORE, pilot);
  yield* recheck;
  return Response.json(
    ImportStatus.make({
      version: 2,
      order: inspectionDigest,
      orderType: order.approval ? "signed" : "legacy",
      staged: saved !== undefined,
    }),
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
      bindings,
      pilot,
      instruction,
      target,
    );
    const staged = readSource(kv);
    if (!intactStaging(kv, staged, session, yield* Clock.currentTimeMillis))
      return conflict();
    const rawOrder = staged && sameSource(staged, source) ? undefined : digest;
    const { approval, validNow } = yield* recheck;
    yield* checkPilot(bindings.STORE, pilot);
    // Import is a comparison, never a grant. One approval stages one source. A
    // fresh approval can replace it until its exact version has been fenced.
    if (rawOrder !== undefined) {
      const history = stagingLabels(
        kv,
        scope,
        source,
        "Pause",
        yield* Clock.currentTimeMillis,
        session,
        approval,
      );
      if (!history?.index) return conflict();
      const { preserve, index } = history;
      const committed = storage.transactionSync(() => {
        if (!validNow()) return false;
        if (preserve) kv.put(legacyKey, preserve);
        kv.put(stagingKey, {
          execution: approval,
          rawOrder,
          version: source.version,
        });
        kv.put(importIndexKey, index);
        kv.put(importSourceKey, source);
        recordExecution(kv, approval);
        return true;
      });
      if (!committed) return deny();
    } else if (!validNow()) return deny();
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
  if (paused && pilot.stamp !== undefined) return conflict();
  // A completed Pause or Activate still needs the intact fence.
  if (instruction._tag !== "Restore" && paused && executedBy(kv, digest)) {
    const { validNow } = yield* recheck;
    yield* checkFence(bindings.STORE, expectedMarker, pilot.version);
    if (!validNow()) return deny();
    return savedHandover(kv, instruction) ?? conflict();
  }
  // Restore needs proof that this order reopened a pilot that is still open.
  if (
    instruction._tag === "Restore" &&
    before?.epoch === instruction.epoch + 1
  ) {
    const found = yield* findReopening(
      kv,
      pilot,
      before.pointer,
      expectedMarker,
    );
    if (found?.approval.digest === digest) {
      if (!found.unchanged && !found.published) return conflict();
      const { validNow } = yield* recheck;
      yield* checkPilot(bindings.STORE, pilot);
      if (!(yield* confirmReopening(storage, found.approval, validNow)))
        return deny();
      return savedHandover(kv, instruction) ?? conflict();
    }
  }
  const advancing =
    (instruction._tag === "Activate" && before?.epoch === instruction.epoch) ||
    (instruction._tag === "Pause" && before === null);
  if (
    advancing &&
    !canAdvance(
      kv,
      source,
      proposed,
      session,
      yield* Clock.currentTimeMillis,
      paused,
    )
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
    if (!(yield* confirmed(bindings, target))) return conflict();
    // Fence the pilot first. A lost comparison leaves it authoritative and
    // a lost reply can resume with this exact marker after a restart.
    let fenceVersion = pilot.version;
    if (!paused) {
      const { approval, validNow } = yield* recheck;
      if (!sameDecision(proposed, approval)) return conflict();
      if (pilot.version !== source.version || pilot.etag !== source.etag)
        return conflict();
      yield* checkPilot(bindings.STORE, pilot);
      if (!validNow()) return deny();
      const saved = yield* Effect.tryPromise({
        try: () =>
          bindings.STORE.put(key, expectedMarker, {
            onlyIf: { etagMatches: source.etag },
          }),
        catch: conflict,
      });
      if (!saved) return conflict();
      fenceVersion = saved.version;
    }
    const { approval, validNow } = yield* recheck;
    yield* checkFence(bindings.STORE, expectedMarker, fenceVersion);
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
  if (!(yield* confirmed(bindings, target))) return conflict();
  if (instruction._tag !== "Restore" && !paused) return conflict();
  if (instruction._tag === "Restore" && !paused && before.writer !== "pilot")
    return conflict();

  // Close the SQLite gate first. On interruption the same instruction can
  // finish the conditional write, with both sides refusing new releases.
  const { approval, validNow } = yield* recheck;
  if (advancing && !sameDecision(proposed, approval)) return conflict();
  // Proof and approval checks can outlive the fence or another order's stamp.
  if (instruction._tag !== "Restore" || before.epoch === instruction.epoch)
    yield* checkFence(bindings.STORE, expectedMarker, pilot.version);
  else yield* checkPilot(bindings.STORE, pilot);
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
    if (result.ok && currentHandover(kv)?.epoch !== before.epoch) {
      recordExecution(kv, approval);
      if (instruction._tag === "Restore")
        recordClose(kv, approval.digest, pilot.version);
    }
    return result;
  });
  if (!response.ok || instruction._tag !== "Restore") return response;
  const after = currentHandover(kv);
  if (!after || after.epoch !== instruction.epoch + 1) return conflict();
  // Another order may have reopened the pilot. This one can read that result.
  const found = yield* findReopening(kv, pilot, after.pointer, expectedMarker);
  if (found) {
    if (!found.unchanged) return conflict();
    if (!(yield* confirmReopening(storage, found.approval, validNow)))
      return deny();
    return response;
  }
  if (!paused) return conflict();
  const admitted = yield* recheck;
  yield* checkFence(bindings.STORE, expectedMarker, pilot.version);
  yield* reopenPilot(storage, bindings.STORE, pilot, after.pointer, admitted);
  return response;
});
