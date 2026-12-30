import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
import { deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import { manifestKey, pointerKey } from "./desired.ts";
import {
  directOwner,
  executionRegistration,
  isolated,
  savedExpiry,
} from "./direct-admission.ts";
import {
  confirmDirect,
  directRequest,
  DirectRegistration,
  matchesDirect,
} from "./direct-reservation.ts";
import { Change, Environment } from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import { Authority, commandKey } from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { grant } from "./permissions.ts";
import { decide, deliver, execution } from "./worker.ts";

export const DirectExecution = Schema.Struct({
  action: Schema.Literals(["Start", "Deliver"]),
  target: Target,
});
const model = Environment.definition.state;
const decode = Schema.decodeUnknownOption(model, { onExcessProperty: "error" });
const same = Schema.toEquivalence(model);
const sameTarget = Schema.toEquivalence(Target);
const sameRegistration = Schema.toEquivalence(DirectRegistration);
const validTarget = Schema.is(Target);
const verify = verifier();
const unavailable = () => deny(503);

function phase(kv: SyncKvStorage, expected: typeof model.Type) {
  const snapshot = decode(kv.get("state"));
  if (Option.isNone(snapshot) || !same(snapshot.value, expected)) return false;
  if (expected._tag === "approved") return isolated(kv);
  if (
    expected._tag !== "executing" ||
    !directOwner(kv) ||
    kv.get("dispatch") !== true
  )
    return false;
  const target = execution(expected);
  const pending = kv.get("pending");
  const applied = kv.get("applied");
  const at = kv.get("appliedAt");
  if (applied === null)
    return (
      at === undefined &&
      (pending === undefined ||
        (validTarget(pending) && sameTarget(pending, target)))
    );
  return (
    pending === undefined &&
    validTarget(applied) &&
    sameTarget(applied, target) &&
    typeof at === "number" &&
    Number.isSafeInteger(at) &&
    at > 0
  );
}

// The isolated host owns the archive and both R2 destinations. Reuse the
// existing coordinator for the generation change and every external write.
export const executeDirect = Effect.fn("coordinator.executeDirect")(
  function* (
    ctx: DurableObjectState,
    bindings: TrustedBindings,
    request: Request,
    { action, target }: typeof DirectExecution.Type,
    stop?: "manifest" | "pointer" | "provider",
    beforeCommit: Effect.Effect<void> = Effect.void,
  ) {
    const { storage } = ctx;
    const { kv } = storage;
    const { scope, operation } = target;
    if (
      ctx.id.name !== scope ||
      target.generation !== 0 ||
      bindings.HANDOVER !== undefined ||
      request.method !== "POST"
    )
      return deny();
    const folder = executionRegistration(kv);
    if (
      !folder ||
      !matchesDirect(folder) ||
      folder.rules.scope !== scope ||
      folder.archive.view.serving.current !== null ||
      new URL(request.url).origin !== folder.binding.origin
    )
      return deny();
    const { rules, reviewer, policyVersion } = folder;
    const clock = yield* Clock.Clock;
    let previous = clock.currentTimeMillisUnsafe();
    const runner = yield* authenticatedActor(rules.policy, request, verify);
    const actor = runner.principal;
    const original = yield* directRequest(folder, operation);
    if (
      !sameTarget(target, original) ||
      rules.delegations.some((d) => d.operation === operation) ||
      rules.policy.verifiers?.includes(original.actor)
    )
      return deny();
    const approval = Change.make({
      ...target,
      actor: reviewer,
      allowed: true,
      action: { _tag: "Approve", fresh: true },
    });
    const start = Change.make({
      ...target,
      actor,
      allowed: true,
      action: {
        _tag: "Start",
        fresh: true,
        compatible: true,
        requesterGranted: true,
        approverGranted: true,
      },
    });
    const authority = yield* Schema.decodeEffect(Authority)({
      policyVersion,
      expires: runner.expires,
    }).pipe(Effect.mapError(() => deny()));
    const snapshot = decode(kv.get("state"));
    if (Option.isNone(snapshot)) return deny(409);
    const state = snapshot.value;
    if (
      (state._tag !== "approved" && state._tag !== "executing") ||
      state.staticScope !== scope ||
      state.scope !== scope ||
      state.operation !== operation ||
      state.live !== null ||
      state.liveEvidence ||
      state.previous ||
      state.failed ||
      state.requester !== original.actor ||
      state.verifier !== reviewer ||
      state.approver !== reviewer ||
      (state._tag === "approved"
        ? action !== "Start" || state.generation !== 0
        : state.executor !== actor || state.generation !== 1) ||
      !sameTarget({ ...state, generation: target.generation }, target)
    )
      return deny(409);

    const authorized = () => {
      const current = executionRegistration(kv);
      if (!current || !sameRegistration(current, folder) || !phase(kv, state))
        return false;
      const requested = savedExpiry(kv, original, authority);
      const approved = savedExpiry(kv, approval, authority);
      const started =
        state._tag === "executing"
          ? savedExpiry(kv, start, authority)
          : runner.expires;
      // Do not use a time from before storage reads for a durable decision.
      const now = clock.currentTimeMillisUnsafe();
      if (
        !requested ||
        !approved ||
        !started ||
        !(now >= previous) ||
        now >= Math.min(requested, approved, started) ||
        !runner.sessionActiveAt(now) ||
        !grant(rules, original.actor, "Request", target, now) ||
        !grant(rules, reviewer, "Approve", target, now) ||
        !grant(rules, rules.observer, "Observe", target, now) ||
        !grant(rules, actor, action, target, now)
      )
        return false;
      previous = now;
      return true;
    };
    const recheck = Effect.fnUntraced(function* (
      inspect: Effect.Effect<void, Response> = Effect.void,
    ) {
      if (!authorized()) return yield* Effect.fail(deny());
      yield* confirmDirect(bindings.STORE, folder, authorized);
      yield* inspect;
      yield* checkWriter(kv, bindings, request, scope);
      if (!authorized()) return yield* Effect.fail(deny());
    });
    yield* recheck();
    if (action === "Start") {
      if (state._tag === "approved") {
        const first = Target.make({
          ...target,
          generation: Target.fields.generation.make(1),
        });
        if (
          (yield* bindings.PROVIDER.read(scope)).target ||
          (yield* Effect.tryPromise({
            try: () => bindings.STORE.head(pointerKey(scope)),
            catch: unavailable,
          })) ||
          (yield* Effect.tryPromise({
            try: () => bindings.STORE.head(manifestKey(first)),
            catch: unavailable,
          }))
        )
          return deny(409);
        yield* recheck();
      }
      return yield* Effect.try({
        try: () =>
          storage.transactionSync(() => {
            if (!authorized()) return deny();
            const reply = decide(kv, state, start, authority, previous);
            if (!reply.ok || kv.get(commandKey(start)) === undefined)
              return deny(409);
            if (state._tag === "approved") kv.put("dispatch", true);
            return reply;
          }),
        catch: unavailable,
      });
    }
    if (state._tag !== "executing") return deny(409);
    const response = yield* deliver(
      storage,
      bindings,
      state,
      {
        _tag: "Deliver",
        target: execution(state),
        ...(stop ? { stop } : {}),
      },
      {
        beforeWrite: recheck,
        beforeAcknowledge: (inspect) =>
          Effect.andThen(recheck(inspect), beforeCommit),
        acknowledgementTime: () => (authorized() ? previous : undefined),
      },
    );
    return response.ok && !authorized() ? deny() : response;
  },
  Effect.catch((error) =>
    Effect.succeed(error instanceof Response ? error : unavailable()),
  ),
);
