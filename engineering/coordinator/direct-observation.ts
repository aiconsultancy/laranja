import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
import { initialState } from "../../src/release/index.ts";
import { deny, observationWindowMs, type Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { observationRegistration } from "./direct-admission.ts";
import {
  DirectRegistration,
  directRequest,
  matchesDirect,
} from "./direct-reservation.ts";
import { Change, Environment } from "./environment.ts";
import { recoveryClock } from "./hold-clock.ts";
import { authenticatedActor } from "./identity.ts";
import { Authority, commandKey, inspectJournal } from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { grant } from "./permissions.ts";
import { confirmed, decide } from "./worker.ts";

const verifyObservation = verifier({}, "tracked");
const strict = { onExcessProperty: "error" } as const;
const stateOf = Schema.decodeUnknownOption(
  Environment.definition.state,
  strict,
);
const applied = Schema.decodeUnknownOption(Target, strict);
const sameTarget = Schema.toEquivalence(Target);
const sameCommand = Schema.toEquivalence(Change);
const sameRegistration = Schema.toEquivalence(DirectRegistration);
const conflict = () => deny(409);

// Isolated first-generation service. As for signed delivery, the operator
// freezes the registered authority and the single writer for this command.
export const observeDirect = Effect.fn("coordinator.observeDirect")(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  report: typeof Report.Type,
  beforeCommit: Effect.Effect<void> = Effect.void,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const { target, healthy, observedAt, observer } = report;
  const { scope, operation } = target;
  if (
    ctx.id.name !== scope ||
    target.generation !== 1 ||
    bindings.HANDOVER !== undefined ||
    request.method !== "POST"
  )
    return deny();
  const input = Change.make({
    ...target,
    actor: observer,
    allowed: true,
    action: { _tag: "Observe", healthy, observedAt, fresh: true },
  });
  const settled = kv.get(commandKey(input)) !== undefined;
  const folder = observationRegistration(kv, target, settled);
  if (
    !folder ||
    !matchesDirect(folder) ||
    folder.rules.scope !== scope ||
    folder.archive.view.serving.current !== null ||
    request.url !== folder.binding.origin + "/_direct-observe"
  )
    return deny();
  const { rules, policyVersion } = folder;
  const clock = yield* Clock.Clock;
  const verification = recoveryClock(clock, 0);
  const received = verification.clock.currentTimeMillisUnsafe();
  const actor = yield* authenticatedActor(
    rules.policy,
    request,
    verifyObservation,
  ).pipe(
    Effect.provideService(Clock.Clock, verification.clock),
    Effect.mapError(() => deny()),
  );
  if (
    actor.principal !== observer ||
    observer !== rules.observer ||
    rules.delegations.some((d) => d.operation === operation)
  )
    return deny();
  const authority = yield* Schema.decodeEffect(Authority)({
    policyVersion,
    expires: actor.expires,
  }).pipe(Effect.mapError(() => deny()));
  const original = yield* directRequest(folder, operation);
  if (
    original.generation !== 0 ||
    !sameTarget({ ...target, generation: original.generation }, original)
  )
    return conflict();
  const allowed = (at: number) =>
    actor.sessionActiveAt(at) &&
    grant(rules, observer, "Observe", original, at);
  if (
    !allowed(received) ||
    observedAt > received ||
    (!settled && !allowed(observedAt))
  )
    return deny();

  const snapshot = () =>
    directSnapshot(
      kv,
      folder,
      target,
      original,
      observedAt,
      settled ? input : undefined,
    );
  if (!snapshot()) return conflict();
  if (!settled) {
    yield* checkWriter(kv, bindings, request, scope);
    if (
      !(yield* confirmed(bindings, target).pipe(
        Effect.mapError(() => deny(503)),
      ))
    )
      return conflict();
  }
  // Direct reports expire at equality. Check both sides of staging,
  // including the synchronous journal writes inside the transaction.
  function checkTime(now: number, previous: number) {
    if (!Number.isSafeInteger(now) || now < previous || !allowed(now))
      throw deny();
    if (!settled && now - observedAt >= observationWindowMs) throw conflict();
  }
  yield* beforeCommit;
  let decidedAt = received;
  const response = yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        const state = snapshot();
        if (!state) return conflict();
        const now = clock.currentTimeMillisUnsafe();
        if (!verification.validAt(actor.sessionActiveAt, now, now))
          throw deny();
        checkTime(now, received);
        const result = decide(kv, state, input, authority, now);
        if (!result.ok || kv.get(commandKey(input)) === undefined)
          throw conflict();
        // Authorization is decided here under the write lock. Storage
        // finalization may finish later and cannot be undone by this caller.
        decidedAt = clock.currentTimeMillisUnsafe();
        checkTime(decidedAt, now);
        return result;
      }),
    catch: (error) => (error instanceof Response ? error : deny(503)),
  });
  if (!response.ok) return response;
  // Never acknowledge a late return as a timely success. As with a dropped
  // reply, the caller must recover the exact decision under current grants.
  const returned = clock.currentTimeMillisUnsafe();
  if (
    !Number.isSafeInteger(returned) ||
    returned < decidedAt ||
    !allowed(returned) ||
    (!settled && returned - observedAt >= observationWindowMs)
  )
    return deny(503);
  response.headers.set("Cache-Control", "no-store");
  return response;
});

// Replay only this exact reservation, including all three original
// authorities. Later expiry never undoes a completed dispatch. Bound
// application by the observation time or, while awaiting one, the read.
// Require the exact observation only when it is already in the journal.
export function directSnapshot(
  kv: SyncKvStorage,
  folder: typeof DirectRegistration.Type,
  target: typeof Target.Type,
  original: Change,
  through: number,
  recorded?: Change,
) {
  const { policyVersion, rules, reviewer } = folder;
  const settled = recorded !== undefined;
  if (
    recorded &&
    (recorded.action._tag !== "Observe" ||
      recorded.action.observedAt !== through)
  )
    return;

  const current = observationRegistration(kv, target, settled);
  const state = stateOf(kv.get("state"));
  const live = applied(kv.get("applied"));
  const since = kv.get("appliedAt");
  if (
    !current ||
    !sameRegistration(current, folder) ||
    kv.get("dispatch") !== true ||
    kv.get("pending") !== undefined ||
    Option.isNone(live) ||
    !sameTarget(live.value, target) ||
    !Schema.is(Schema.Natural)(since) ||
    since === 0 ||
    since > through ||
    Option.isNone(state) ||
    state.value._tag !== (settled ? "idle" : "executing")
  )
    return;
  const valid = inspectJournal(
    kv,
    initialState,
    target,
    state.value,
    target,
    [],
    (command, saved) => {
      if (saved.delegation || saved.policyVersion !== policyVersion)
        return false;
      const at = command.action._tag === "Observe" ? through : since;
      if (
        saved.expires <= at ||
        !grant(rules, command.actor, command.action._tag, original, at)
      )
        return false;
      switch (command.action._tag) {
        case "Request":
          return sameCommand(command, original);
        case "Approve":
          return command.actor === reviewer;
        case "Start":
          return command.actor === rules.policy.runner;
        case "Observe":
          return recorded !== undefined && sameCommand(command, recorded);
        case "Cancel":
        case "Rollback":
          return false;
      }
    },
  );
  return valid ? state.value : undefined;
}
