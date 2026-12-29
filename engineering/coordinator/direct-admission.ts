import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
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

function isolated(kv: SyncKvStorage) {
  return (
    kv.get(recoveryHoldKey) === undefined &&
    currentHandover(kv) === null &&
    !hasImport(kv) &&
    kv.get("dispatch") === false &&
    kv.get("pending") === undefined &&
    kv.get("applied") === null
  );
}

type Prepared = Effect.Success<ReturnType<typeof prepareDirectAdmission>>;
type State = typeof Environment.definition.state.Type;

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
      kv.get("count") === 0 &&
      kv.get(retainedFolder) === undefined &&
      kv.get(request) === undefined &&
      kv.get(approval) === undefined
    );
  if (state._tag !== "reserved" && state._tag !== "approved") return false;
  const original = registration(kv.get(retainedFolder));
  if (
    Option.isNone(original) ||
    !sameRegistration(original.value, registered) ||
    !sameTarget(state, command) ||
    state.verifier !== registered.reviewer ||
    state.requester !== registered.archive.view.principal ||
    kv.get("order:1") !== request
  )
    return false;
  return state._tag === "reserved"
    ? kv.get("count") === 1 && kv.get(approval) === undefined
    : state.approver === registered.reviewer &&
        kv.get(approval) !== undefined &&
        kv.get("count") === 2 &&
        kv.get("order:2") === approval;
}

// Only replay an identical command. A fresh login cannot extend the saved
// authority. Approval also needs the exact Request, checked by the guard.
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
  const prior = entry(kv.get(commandKey(command)));
  if (Option.isNone(prior)) return;
  const { input, receipt, authority: original } = prior.value;
  if (
    !sameCommand(input, command) ||
    receipt.operation !== command.operation ||
    receipt.generation !== command.generation ||
    receipt.result !==
      (command.action._tag === "Request" ? "reserved" : "approved") ||
    !original ||
    original.delegation ||
    original.policyVersion !== authority.policyVersion
  )
    return;
  return original.expires;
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
      current: () => kv.get(currentFolder),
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
