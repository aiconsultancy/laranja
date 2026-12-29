import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema, Stream } from "effect";

import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { encodeFence, fenceMaxSize, State } from "../../src/release/index.ts";
import {
  cancelledWindow,
  deny,
  inspectedObservation,
  openWindow,
  type PolicyUse,
  policyUse,
  reconciliation,
  unobserved,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  type Change,
  Generation,
  inFlight,
  isRollback,
  ReleaseId,
  Scope,
} from "./environment.ts";
import {
  approvedOrder,
  checkedOrder,
  committedApprovals,
  executedBy,
  recordExecution,
  orderedPolicies,
  decisionUse,
  type Decision,
} from "./handover-approval.ts";
import {
  currentHandover,
  Epoch,
  handover,
  idlePointer,
  HandoverInstruction,
  permits,
  savedHandover,
  transitionReceipts,
} from "./handover.ts";
import {
  commandKey,
  JournalEntry,
  journalKey,
  reconcileKey,
} from "./journal.ts";
import { verifyPilot } from "./proof.ts";
import {
  confirmReopening,
  findReopening,
  reopenPilot,
  reopeningRecord,
} from "./reopening.ts";
import { consistentEvidence } from "./snapshot.ts";
import { type Bindings, confirmed } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
  HANDOVER?: string;
}

const conflict = () => deny(409);
const exact = Schema.toEquivalence(Target);
const samePointer = Schema.toEquivalence(State);
export const hasImport = (kv: SyncKvStorage) => kv.get(backup) !== undefined;
const encodePointer = Schema.encodeEffect(Schema.fromJsonString(State));
const key = "release";
const backup = "migration:source";
const maxPilotPointerSize = 64 * 1024;
const Source = Schema.Struct({
  instruction: HandoverInstruction.cases.Import,
  target: Target,
  etag: Schema.NonEmptyString,
  version: Schema.NonEmptyString,
});
const sameSource = Schema.toEquivalence(Source);
const decodeSource = Schema.decodeUnknownOption(Source, {
  onExcessProperty: "error",
});
const readSource = (kv: Pick<SyncKvStorage, "get">) =>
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

function matchesTarget(pointer: typeof State.Type, target: typeof Target.Type) {
  return (
    pointer.current !== null &&
    Generation.make(pointer.generation) === target.generation &&
    ReleaseId.make(pointer.current) === target.plan.release &&
    pointer.currentEvidence === target.plan.evidence
  );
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
  return source;
});

type ReadHost = Pick<DurableObjectState, "id"> & {
  readonly storage: { readonly kv: Pick<SyncKvStorage, "get" | "list"> };
};
const requireEmptyBody = Effect.fnUntraced(function* (request: Request) {
  const { body } = request;
  if (body !== null) {
    // Workerd can expose an empty POST as a stream. Read at most one data
    // chunk. Bound the wait because TrustedHost serialises all operations.
    const first = yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => deny(400),
    }).pipe(
      Stream.filter((chunk) => chunk.byteLength > 0),
      Stream.runHead,
      Effect.timeout("1 second"),
      Effect.mapError(() => deny(400)),
    );
    if (Option.isSome(first)) return yield* Effect.fail(deny(400));
  }
});

const sameInstruction = Schema.toEquivalence(HandoverInstruction);

function matchesImport(
  source: typeof Source.Type,
  imports: NonNullable<ReturnType<typeof committedApprovals>>["imports"],
  applied: typeof Target.Type,
  pending: typeof Target.Type | undefined,
) {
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
  const pointers = new Map([[original.generation, original]]);
  let found = false;
  for (const step of imports) {
    const { instruction, target } = step.approval.order;
    if (instruction._tag !== "Import") return;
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
    pointers.set(pointer.generation, pointer);
    if (
      sameInstruction(instruction, source.instruction) &&
      exact(target, source.target)
    )
      found = true;
  }
  return found || !imports.length ? pointers.values() : undefined;
}

// A reservation excludes competing operations. The latest operation's
// decisions must therefore occupy consecutive positions at the journal tail.
// Earlier completed switches each needed at least admission and observation.
function indexedTail(
  kv: Pick<SyncKvStorage, "get">,
  input: Change,
  count: number,
  switches: number,
  applied: typeof Target.Type,
) {
  const { action, operation, plan } = input;
  const tag = action._tag;
  const tail: Change["action"]["_tag"][] = ["Request"];
  if (tag === "Cancel") {
    if (kv.get(journalKey("Approve", operation)) !== undefined)
      tail.push("Approve");
    tail.push("Cancel");
  } else if (tag === "Rollback" || (tag === "Observe" && isRollback(plan))) {
    tail[0] = "Rollback";
    if (tag === "Observe") tail.push(tag);
  } else if (tag !== "Request") {
    tail.push("Approve");
    if (tag !== "Approve") tail.push("Start");
    if (tag === "Observe") tail.push(tag);
  }
  const advanced = tag === "Start" || tag === "Rollback" || tag === "Observe";
  const earlier = switches - (advanced ? 1 : 0);
  // A known earlier promotion also required Approve and Start.
  const priorPromotion =
    earlier > 0 &&
    !isRollback(applied.plan) &&
    (advanced
      ? applied.generation === input.generation && tag !== "Observe"
      : true);
  const remaining = count - tail.length;
  const extra = remaining - (earlier * 2 + (priorPromotion ? 2 : 0));
  // Completing a promotion instead of a rollback costs two extra rows.
  // Any prior cancellation consumes two or three. One spare row is impossible.
  return (
    earlier >= 0 &&
    extra >= 0 &&
    extra !== 1 &&
    tail.every(
      (step, i) =>
        kv.get("order:" + (remaining + i + 1)) === journalKey(step, operation),
    )
  );
}

function latestWindow(
  kv: Pick<SyncKvStorage, "get">,
  original: typeof Target.Type,
  {
    state,
    applied,
    instruction,
    receipts,
  }: NonNullable<ReturnType<typeof transitionReceipts>>,
  through: number,
) {
  const open = () => openWindow(kv, state, through, instruction.original);
  const count = kv.get("count");
  if (
    !Schema.is(Schema.Natural)(count) ||
    !Number.isSafeInteger(count) ||
    kv.get("order:" + (count + 1)) !== undefined
  )
    return;
  if (count === 0)
    return state._tag === "idle" && applied.generation === original.generation
      ? open()
      : undefined;
  const key = kv.get("order:" + count);
  if (
    typeof key !== "string" ||
    !/^(?:Start|Approve|admit|Observe|Cancel):[a-z][a-z0-9-]{0,62}$/.test(key)
  )
    return;
  const entry = Schema.decodeUnknownOption(JournalEntry, {
    onExcessProperty: "error",
  })(kv.get(key));
  if (Option.isNone(entry)) return;
  const { input, authority, receipt } = entry.value;
  if (
    !authority ||
    !input.allowed ||
    commandKey(input) !== key ||
    input.scope !== original.scope ||
    input.operation !== receipt.operation ||
    receipt.generation !== state.generation ||
    !indexedTail(
      kv,
      input,
      count,
      state.generation - original.generation,
      applied,
    )
  )
    return;
  if (state._tag === "idle") {
    if (input.action._tag === "Cancel")
      return receipt.result === "cancelled" &&
        input.generation === state.generation &&
        receipts.some((step) => step.instruction._tag === "Activate")
        ? cancelledWindow(kv, state, input, authority, instruction.original)
        : undefined;
    return input.action._tag === "Observe" &&
      input.operation === applied.operation &&
      receipt.result === (state.failed ? "failed" : "verified")
      ? open()
      : undefined;
  }
  const action = {
    reserved: "Request",
    approved: "Approve",
    executing: "Start",
    recovering: "Rollback",
  } as const;
  return input.operation === state.operation &&
    input.action._tag === action[state._tag] &&
    receipt.result === (state._tag === "recovering" ? "executing" : state._tag)
    ? open()
    : undefined;
}

// Pause clears the acknowledgement time. A later applied generation
// requires an acknowledgement after Activate. Observe settles that switch
// atomically, even when a later operation has already been reserved.
function switchTimes(
  kv: Pick<SyncKvStorage, "get" | "list">,
  original: typeof Target.Type,
  history: NonNullable<ReturnType<typeof transitionReceipts>>,
  now: number,
  policyVersion: PolicyUse["policyVersion"],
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
  const admission = latestWindow(
    kv,
    original,
    history,
    acknowledged && Schema.is(Schema.Natural)(since) ? since : now,
  );
  if (!admission) return undefined;
  const open = admission.steps;
  const proofs = admission.proof ? [admission.proof] : [];
  if (applied.generation === original.generation) {
    // Start cannot be cancelled. While the imported pointer is still
    // applied, only the first promotion can have started, under any label.
    const starts = new Map(kv.list({ prefix: "Start:", limit: 2 }));
    if (state._tag === "executing") {
      if (
        starts.size !== 1 ||
        !starts.has(journalKey("Start", state.operation))
      )
        return;
    } else if (starts.size !== 0) return;
    return since === undefined &&
      exact(applied, original) &&
      kv.get(reconcileKey(applied)) === undefined &&
      unobserved(kv, applied)
      ? { restoreAfter: 0, paths: [open], proofs }
      : undefined;
  }
  if (!Schema.is(Schema.Natural)(since) || since > now) return undefined;
  const reconciled = reconciliation(kv, applied, since, now);
  if (reconciled === undefined) return undefined;
  if (acknowledged)
    return { restoreAfter: 0, paths: [[...open, ...reconciled.steps]], proofs };
  const report = inspectedObservation(
    kv,
    applied,
    since,
    reconciled,
    now,
    state,
    instruction.original,
  );
  if (!report || report.healthy !== !state.failed) return;
  // A refresh may precede or follow open reservations or rollback
  // takeover. A pending promotion, however, rechecked all its original
  // grants on dispatch and does not allow refresh afterwards.
  const pendingPromotion = state._tag === "executing" && pending !== undefined;
  const paths: PolicyUse[][] = [];
  const { steps, refresh, restoreAfter } = report;
  if (!refresh) paths.push([...steps, ...open]);
  else {
    const last = pendingPromotion ? 0 : open.length;
    for (let i = 0; i <= last; i++)
      paths.push([...steps, ...open.slice(0, i), refresh, ...open.slice(i)]);
  }
  // A rollback may dispatch with freshly checked authority. If its
  // last retained decision already used the inspection policy, the
  // intervening dispatch must have used that same version too.
  const dispatcher = open.at(-1);
  if (state._tag === "recovering" && pending !== undefined && dispatcher)
    for (const path of paths)
      if (path.at(-1)?.policyVersion === policyVersion)
        path.push({
          policyVersion,
          from: 0,
          through: now,
          grants: dispatcher.grants,
        });
  return { restoreAfter, paths, proofs: [report.proof, ...proofs] };
}

// A private inspection uses a separate CONTROL key. Supplying an old order
// here cannot make it available to the approval or execution handlers.
export const handoverReceipt = Effect.fnUntraced(function* (
  ctx: ReadHost,
  bindings: TrustedBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "reader");
  yield* requireEmptyBody(request);
  const {
    order: { instruction },
    digest,
    recheck,
    scope,
  } = checked;
  if (!Schema.is(ProductionEnvironment)(scope)) return deny();
  if (instruction._tag === "Import") return conflict();
  const { kv } = ctx.storage;
  const now = yield* Clock.currentTimeMillis;
  const saved = committedApprovals(kv, checked, now);
  const history = transitionReceipts(kv, scope);
  if (!saved || !history || history.receipts.length !== saved.transitions.size)
    return conflict();
  const { execution, transitions, imports } = saved;
  const { receipts, applied } = history;
  // Approvals can be obtained early. Only their use must follow phase order.
  // All Import stagings preceded Pause, with a matching staging last.
  let earliest = Math.max(
    0,
    ...imports.map((entry) => entry.approval.approvedAt),
  );
  const source = readSource(kv);
  if (!source || !sameInstruction(source.instruction, history.instruction))
    return conflict();
  const staging = matchesImport(source, imports, applied, history.pending);
  if (!staging) return conflict();
  // Static origins compare generations, while some providers additionally
  // reserve the pilot operation label. Do not certify an ambiguous switch.
  if (
    applied.generation !== source.target.generation &&
    (applied.operation === source.target.operation ||
      imports.some(
        ({ approval }) => approval.order.target.operation === applied.operation,
      ))
  )
    return conflict();
  const times = switchTimes(
    kv,
    source.target,
    history,
    now,
    checked.session.authority.policyVersion,
  );
  if (
    !times?.paths.length ||
    !consistentEvidence(
      history.instruction.original,
      staging,
      history.state,
      times.proofs,
    )
  )
    return conflict();
  const gates: Decision[] = [];
  for (const step of receipts) {
    // Restore captures the last applied target. Earlier transitions used
    // the staged pilot target, even if the coordinator has since advanced.
    const expected =
      step.instruction._tag === "Restore" ? applied : source.target;
    const window = transitions.get(step.instruction._tag);
    if (!window) return conflict();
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
      return conflict();
  }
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
    !times.paths.some((path) =>
      orderedPolicies(
        [...prefix, ...path, ...suffix],
        imports,
        [...gates, ...decisions],
        checked.session,
      ),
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
  yield* requireEmptyBody(request);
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
  const latest = yield* readPilot(bindings.STORE);
  if (latest.version !== pilot.version || latest.etag !== pilot.etag)
    return conflict();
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
  const { scope, digest, instruction, target, recheck } = yield* approvedOrder(
    ctx,
    bindings,
    request,
  );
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
    const approval = yield* recheck;
    // Import is a comparison, never a grant. One approval stages one source. A
    // fresh approval can replace it until its exact version has been fenced.
    const staged = readSource(kv);
    if (!staged || !sameSource(staged, source)) {
      const used = executedBy(kv, digest);
      if (used?.approvedAt === approval.approvedAt) return conflict();
      storage.transactionSync(() => {
        kv.put(backup, source);
        recordExecution(kv, approval);
      });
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
      yield* recheck;
      confirmReopening(storage, found.approval);
      return savedHandover(kv, instruction) ?? conflict();
    }
  }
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
      if (pilot.version !== source.version || pilot.etag !== source.etag)
        return conflict();
      yield* recheck;
      const saved = yield* Effect.tryPromise({
        try: () =>
          bindings.STORE.put(key, expectedMarker, {
            onlyIf: { etagMatches: source.etag },
          }),
        catch: conflict,
      });
      if (!saved) return conflict();
    }
    const approval = yield* recheck;
    return yield* Effect.try({
      try: () =>
        storage.transactionSync(() => {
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
  const approval = yield* recheck;
  const response = storage.transactionSync(() => {
    const latest = idlePointer(kv, scope);
    const serving = kv.get("applied");
    if (
      !latest ||
      !samePointer(latest, candidate) ||
      !Schema.is(Target)(serving) ||
      !exact(serving, target)
    )
      return conflict();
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
    confirmReopening(storage, found.approval);
    return response;
  }
  if (!paused) return conflict();
  const admitted = yield* recheck;
  yield* reopenPilot(storage, bindings.STORE, pilot, after.pointer, admitted);
  return response;
});
