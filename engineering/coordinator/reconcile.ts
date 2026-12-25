import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema } from "effect";

import { Principal } from "../../src/release/index.ts";
import { current, deny, type Session } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment, inFlight } from "./environment.ts";
import {
  Authority,
  recoveryAttribution,
  rollbackRecovery,
  started,
} from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { confirmed, execution } from "./worker.ts";

const RecoveryReceipt = Schema.Struct({
  target: Target,
  operator: Principal,
  acknowledgedAt: Schema.Natural,
  authority: Authority,
});
const sameTarget = Schema.toEquivalence(Target);
const strict = { onExcessProperty: "error" } as const;
const readApplied = Schema.decodeUnknownOption(Schema.NullOr(Target), strict);
const readPending = Schema.decodeUnknownOption(Target, strict);
const readReceipt = Schema.decodeUnknownOption(RecoveryReceipt, strict);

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
    !principal.startsWith("user:") ||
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
    !started(kv, target)
  )
    return deny(409);

  const ack = acknowledgement(kv, target);
  const recovery = rollbackRecovery(kv, target);
  if (!ack || recovery === null) return deny(409);
  const key = "recovery:reconcile:" + target.operation;
  const saved = kv.get(key);
  if (saved !== undefined) {
    const receipt = readReceipt(saved);
    if (
      !ack.applied ||
      Option.isNone(receipt) ||
      !sameTarget(receipt.value.target, target)
    )
      return deny(409);
  }

  if (!(yield* confirmed(bindings, target))) return deny(409);
  yield* checkWriter(kv, bindings, request, scope);
  const now = yield* current(bindings.CONTROL, session);
  if (ack.applied && ack.since > now) return deny(409);

  if (saved === undefined) {
    storage.transactionSync(() => {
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
    });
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
