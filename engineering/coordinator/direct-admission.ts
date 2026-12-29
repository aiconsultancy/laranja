import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { initialState, State as Pointer } from "../../src/release/index.ts";
import { deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  DirectRegistration,
  prepareDirectAdmission,
  type DirectIntent,
} from "./direct-reservation.ts";
import { Change, Environment } from "./environment.ts";
import { currentHandover } from "./handover.ts";
import { recoveryHoldKey } from "./host.ts";
import { commandKey, JournalEntry, journalKey } from "./journal.ts";
import { checkWriter, hasImport, type TrustedBindings } from "./migration.ts";
import { decide } from "./worker.ts";

export const directHold = "recovery:direct-hold";
export const currentFolder = "direct:current";
export const retainedFolder = "direct:reservation";
const verify = verifier();
const strict = { onExcessProperty: "error" } as const;
const stateOf = Schema.decodeUnknownOption(
  Environment.definition.state,
  strict,
);
const sameState = Schema.toEquivalence(Environment.definition.state);
const registration = Schema.decodeUnknownOption(DirectRegistration, strict);
const sameRegistration = Schema.toEquivalence(DirectRegistration);
const entry = Schema.decodeUnknownOption(JournalEntry, strict);
const sameCommand = Schema.toEquivalence(Change);
const sameTarget = Schema.toEquivalence(Target);
const pointer = Schema.decodeUnknownOption(Pointer, strict);
const samePointer = Schema.toEquivalence(Pointer);

// The target already binds policyVersion. In this isolated service each
// version identifies one registration for the lifetime of the journal.
// Hash opaque versions to give every marker a bounded storage key.
type Folder = typeof DirectRegistration.Type;
const prefix = "direct:revision:";
const maxVersions = 256;
const encodeFolder = Schema.encodeOption(
  Schema.fromJsonString(DirectRegistration),
);
function marker(current: Folder, retired: string[]) {
  return hash(
    [Option.getOrThrow(encodeFolder(current)), ...retired.sort()].join("\n"),
  );
}
export const revisionKey = (folder: Folder) =>
  prefix + hash(folder.policyVersion);

// The current marker commits to the entire bounded set of retired keys.
// Losing even an unrelated retired marker must not free a version for reuse.
function inventory(kv: SyncKvStorage) {
  const current = registration(kv.get(currentFolder));
  if (Option.isNone(current)) return;
  const key = revisionKey(current.value);
  const retired: string[] = [];
  for (const [name, value] of kv.list({ prefix, limit: maxVersions + 1 })) {
    if (name === key) continue;
    if (value !== false || retired.length >= maxVersions - 1) return;
    retired.push(name);
  }
  if (kv.get(key) !== marker(current.value, retired)) return;
  return { current: current.value, retired };
}

function history(kv: SyncKvStorage) {
  const valid = inventory(kv);
  if (!valid) return;
  const { current, retired } = valid;
  const saved = kv.get(retainedFolder);
  const snapshot = stateOf(kv.get("state"));
  if (Option.isNone(snapshot)) return;
  const state = snapshot.value;
  if (state._tag === "idle") {
    if (saved !== undefined || !exactJournal(kv, [])) return;
  } else {
    if (
      state._tag !== "reserved" &&
      state._tag !== "approved" &&
      state._tag !== "executing"
    )
      return;
    const decisions = [journalKey("Request", state.operation)];
    if (state._tag !== "reserved")
      decisions.push(journalKey("Approve", state.operation));
    if (state._tag === "executing")
      decisions.push(journalKey("Start", state.operation));
    const base =
      state._tag === "executing"
        ? { ...state, generation: Target.fields.generation.make(0) }
        : state;
    if (!exactJournal(kv, decisions)) return;
    const original = registration(saved);
    if (
      Option.isNone(original) ||
      decisions.some((key) => {
        const decision = entry(kv.get(key));
        return (
          Option.isNone(decision) ||
          decision.value.authority?.policyVersion !==
            original.value.policyVersion ||
          !sameTarget(decision.value.input, base)
        );
      }) ||
      (!sameRegistration(original.value, current) &&
        !retired.includes(revisionKey(original.value)))
    )
      return;
  }
  return valid;
}

export function executionRegistration(kv: SyncKvStorage) {
  const installed = history(kv)?.current;
  const retained = registration(kv.get(retainedFolder));
  if (
    installed &&
    Option.isSome(retained) &&
    sameRegistration(installed, retained.value)
  )
    return installed;
  return undefined;
}

// Only observation can read the fourth, settled slot. Never reopen the
// installer or accept new admissions on a settled service.
export function observationRegistration(
  kv: SyncKvStorage,
  target: typeof Target.Type,
  settled: boolean,
) {
  const installed = inventory(kv)?.current;
  const retained = registration(kv.get(retainedFolder));
  if (
    !installed ||
    Option.isNone(retained) ||
    !sameRegistration(installed, retained.value)
  )
    return;
  const keys = [
    journalKey("Request", target.operation),
    journalKey("Approve", target.operation),
    journalKey("Start", target.operation),
  ];
  if (settled) keys.push(journalKey("Observe", target.operation));
  return directOwner(kv) && exactJournal(kv, keys) ? installed : undefined;
}

// Only the trusted installer calls this, inside its SQLite transaction.
export function installFolder(kv: SyncKvStorage, next: Folder, first: boolean) {
  if (!isolated(kv)) return false;
  const key = revisionKey(next);
  const retired: string[] = [];
  if (!first) {
    const prior = history(kv);
    if (!prior) return false;
    if (sameRegistration(prior.current, next)) return true;
    if (kv.get(key) !== undefined || prior.retired.length >= maxVersions - 1)
      return false;
    const previous = revisionKey(prior.current);
    retired.push(...prior.retired, previous);
    kv.put(previous, false);
  }
  kv.put(key, marker(next, retired));
  kv.put(currentFolder, next);
  return true;
}

export function directOwner(kv: SyncKvStorage) {
  const original = pointer(kv.get("original"));
  return (
    Option.isSome(original) &&
    samePointer(original.value, initialState) &&
    kv.get(recoveryHoldKey) === undefined &&
    kv.get(directHold) === undefined &&
    currentHandover(kv) === null &&
    !hasImport(kv)
  );
}

export function isolated(kv: SyncKvStorage) {
  return (
    directOwner(kv) &&
    kv.get("appliedAt") === undefined &&
    kv.get("dispatch") === false &&
    kv.get("pending") === undefined &&
    kv.get("applied") === null
  );
}

type Prepared = Effect.Success<ReturnType<typeof prepareDirectAdmission>>;
type State = typeof Environment.definition.state.Type;

// Check both indexes, even beyond gaps and under unrelated operation IDs.
// Reading one more than expected per namespace catches extra decisions.
function exactJournal(kv: SyncKvStorage, decisions: readonly string[]) {
  if (kv.get("count") !== decisions.length) return false;
  const expected = new Set(decisions);
  for (const [index, command] of decisions.entries()) {
    const order = "order:" + (index + 1);
    if (kv.get(order) !== command) return false;
    expected.add(order);
  }
  for (const prefix of [
    "order:",
    "admit:",
    "Approve:",
    "Start:",
    "Observe:",
    "Cancel:",
    "handover:",
    "migration:",
    "recovery:",
    "refresh:",
  ])
    for (const [key] of kv.list({ prefix, limit: decisions.length + 1 }))
      if (!expected.delete(key)) return false;
  return expected.size === 0;
}

// One initial reservation in a fresh environment. The accepted Request pins
// the registration. Only its nominated reviewer can move the same plan on.
function matches(
  kv: SyncKvStorage,
  state: State,
  { registered, command }: Prepared,
) {
  const { operation, scope, generation } = command;
  if (
    state.staticScope !== scope ||
    generation !== 0 ||
    state.generation !== generation ||
    state.live !== null ||
    state.failed ||
    state.liveEvidence ||
    state.previous ||
    registered.archive.view.serving.current !== null
  )
    return false;

  const request = journalKey("Request", operation);
  const approval = journalKey("Approve", operation);
  if (state._tag === "idle")
    return (
      command.action._tag === "Request" &&
      kv.get(retainedFolder) === undefined &&
      exactJournal(kv, [])
    );
  if (state._tag !== "reserved" && state._tag !== "approved") return false;
  const original = registration(kv.get(retainedFolder));
  if (
    Option.isNone(original) ||
    !sameRegistration(original.value, registered) ||
    !sameTarget(state, command) ||
    state.verifier !== registered.reviewer ||
    state.requester !== registered.archive.view.principal
  )
    return false;
  return state._tag === "reserved"
    ? exactJournal(kv, [request])
    : state.approver === registered.reviewer &&
        exactJournal(kv, [request, approval]);
}

export function savedExpiry(
  kv: SyncKvStorage,
  command: Change,
  authority: Prepared["authority"],
) {
  const prior = entry(kv.get(commandKey(command)));
  if (Option.isNone(prior)) return;
  const { input, receipt, authority: original } = prior.value;
  if (
    !sameCommand(input, command) ||
    receipt.operation !== command.operation ||
    receipt.generation !==
      command.generation + (command.action._tag === "Start" ? 1 : 0) ||
    receipt.result !==
      (command.action._tag === "Request"
        ? "reserved"
        : command.action._tag === "Start"
          ? "executing"
          : "approved") ||
    !original ||
    original.delegation ||
    original.policyVersion !== authority.policyVersion
  )
    return;
  return original.expires;
}

// Approval's guard checks the signed Request. A delayed Request must
// still be within both original sessions, even with a fresh login.
function deadline(
  kv: SyncKvStorage,
  state: State,
  { command, authority }: Prepared,
) {
  if (
    state._tag === "idle" ||
    (state._tag === "reserved" && command.action._tag === "Approve")
  )
    return authority.expires;
  const saved = savedExpiry(kv, command, authority);
  if (!saved || state._tag !== "approved" || command.action._tag !== "Request")
    return saved;
  const approval = Change.make({
    ...command,
    actor: state.approver,
    action: { _tag: "Approve", fresh: true },
  });
  const approved = savedExpiry(kv, approval, authority);
  if (!approved) return;
  return saved < approved ? saved : approved;
}

function admit(
  kv: SyncKvStorage,
  before: State,
  prepared: Prepared,
  clock: Clock.Clock,
) {
  const snapshot = stateOf(kv.get("state"));
  if (
    !isolated(kv) ||
    Option.isNone(snapshot) ||
    !sameState(snapshot.value, before) ||
    !matches(kv, before, prepared)
  )
    return deny(409);

  const { registered, command, authority, check } = prepared;
  const expires = deadline(kv, before, prepared);
  const now = clock.currentTimeMillisUnsafe();
  if (!expires || !check(expires)) return deny();
  const response = decide(kv, before, command, authority, now);
  if (!response.ok || kv.get(commandKey(command)) === undefined)
    return deny(409);
  if (before._tag === "idle") kv.put(retainedFolder, registered);
  response.headers.set("Cache-Control", "no-store");
  return response;
}

export const admitDirect = Effect.fn("coordinator.admitDirect")(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  intent: typeof DirectIntent.Type,
  beforeAdmission: Effect.Effect<void, Response> = Effect.void,
) {
  const { storage, id } = ctx;
  const { kv } = storage;
  const { scope } = intent.target;
  const before = stateOf(kv.get("state"));
  if (
    scope !== id.name ||
    bindings.HANDOVER !== undefined ||
    !isolated(kv) ||
    Option.isNone(before)
  )
    return deny(409);
  const prepared = yield* prepareDirectAdmission(
    {
      current: () => history(kv)?.current,
      retained: (operation) => ({
        registration: kv.get(retainedFolder),
        entry: kv.get(journalKey("Request", operation)),
      }),
      state: Effect.sync(() => kv.get("state")),
      store: bindings.STORE,
      scope,
      verify,
    },
    request,
    intent,
  );
  yield* beforeAdmission;
  yield* checkWriter(kv, bindings, request, scope);
  const clock = yield* Clock.Clock;
  return yield* Effect.try({
    try: () =>
      storage.transactionSync(() => admit(kv, before.value, prepared, clock)),
    catch: () => deny(503),
  });
});
