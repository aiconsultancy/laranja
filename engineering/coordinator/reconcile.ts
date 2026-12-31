import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import {
  authorityTime,
  current,
  deny,
  reconciliation,
  type Session,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment, Generation, inFlight } from "./environment.ts";
import {
  RecoveryReceipt,
  matchesRollbackClaim,
  reconcileKey,
  recoveryAttribution,
  rollbackRecovery,
  started,
} from "./journal.ts";
import {
  afterPredecessor,
  switchJournal,
  checkWriter,
  type TrustedBindings,
} from "./migration.ts";
import { recoveryRole } from "./permissions.ts";
import { confirmed, execution } from "./worker.ts";

const sameTarget = Schema.toEquivalence(Target);
const strict = { onExcessProperty: "error" } as const;
const readApplied = Schema.decodeUnknownOption(Schema.NullOr(Target), strict);
const readPending = Schema.decodeUnknownOption(Target, strict);

function acknowledgement(kv: SyncKvStorage, target: typeof Target.Type) {
  const applied = readApplied(kv.get("applied"));
  if (Option.isNone(applied)) return;
  const previous = applied.value;
  const pending = kv.get("pending");
  if (previous && sameTarget(previous, target)) {
    const since = kv.get("appliedAt");
    if (pending === undefined && Schema.is(Schema.Natural)(since))
      return { applied: true, since } as const;
    return;
  }
  if (
    previous &&
    (previous.scope !== target.scope ||
      previous.generation >= target.generation)
  )
    return;
  const intent = readPending(pending);
  if (Option.isSome(intent) && sameTarget(intent.value, target))
    return { applied: false } as const;
  return undefined;
}

// The owning object serialises this command with Deliver and Observe.
export const reconcile = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  session: Session,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const {
    intent: { action, target },
    principal,
    authority,
  } = session;
  const { scope } = target;
  if (
    action !== "Cancel" ||
    scope !== ctx.id.name ||
    !recoveryRole(session.rules, session.principal, target) ||
    authority.delegation
  )
    return deny();

  const state = kv.get("state");
  if (
    kv.get("dispatch") !== true ||
    !Schema.is(Environment.definition.state)(state) ||
    state.staticScope !== scope ||
    !inFlight(state) ||
    !sameTarget(execution(state), target) ||
    !started(kv, target, state.executor)
  )
    return deny(409);

  const ack = acknowledgement(kv, target);
  const recovery = rollbackRecovery(kv, target);
  if (
    !ack ||
    recovery === null ||
    (recovery && recovery.original !== state.executor)
  )
    return deny(409);
  const key = reconcileKey(target);
  const clock = yield* Clock.Clock;
  const before = clock.currentTimeMillisUnsafe();
  if (!switchJournal(kv, scope, before, session)) return deny(409);
  const saved = kv.get(key);
  if (saved !== undefined) {
    if (
      !ack.applied ||
      !matchesRollbackClaim(kv, target, recovery, ack.since) ||
      !reconciliation(kv, target, ack.since, before)
    )
      return deny(409);
  }

  if (!(yield* confirmed(bindings, target))) return deny(409);
  const checked = yield* current(bindings.CONTROL, session, {
    writer: checkWriter(kv, bindings, request, scope),
    started: before,
  });
  if (ack.applied && ack.since > checked) return deny(409);

  if (saved === undefined) {
    const refused = storage.transactionSync(() => {
      const latest = acknowledgement(kv, target);
      if (
        !latest ||
        latest.applied !== ack.applied ||
        (!latest.applied &&
          !afterPredecessor(
            kv,
            scope,
            Generation.make(target.generation - 1),
            checked,
            session,
            recovery,
          )) ||
        (latest.applied && latest.since !== ack.since) ||
        !matchesRollbackClaim(
          kv,
          target,
          recovery,
          ack.applied ? ack.since : checked,
        ) ||
        kv.get(key) !== undefined
      )
        return deny(409);
      const now = authorityTime(
        session,
        clock.currentTimeMillisUnsafe(),
        checked,
      );
      if (now === undefined) return deny();
      if (!ack.applied) {
        kv.put("appliedAt", now);
        kv.put("applied", target);
        kv.delete("pending");
      }
      kv.put(
        key,
        RecoveryReceipt.make({
          target,
          operator: principal,
          acknowledgedAt: now,
          authority,
        }),
      );
      return undefined;
    });
    if (refused) return refused;
  }
  return Response.json(
    {
      result: "awaiting-observation",
      target,
      ...(recovery ? { recovery: recoveryAttribution(recovery) } : {}),
    },
    { headers: { "Cache-Control": "no-store" } },
  );
});
