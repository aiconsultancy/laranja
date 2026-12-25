import type { DurableObjectState } from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { checkRollback, current, deny, type Session } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import {
  executionEntry,
  recoveryAttribution,
  rollbackRecovery,
  rollbackRecoveryKey,
  RollbackRecoveryReceipt,
} from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { grant } from "./permissions.ts";
import { readProvider } from "./provider.ts";
import { confirmed, deliver, execution } from "./worker.ts";

const sameTarget = Schema.toEquivalence(Target);

export const resumeRollback = Effect.fn("coordinator.resumeRollback")(
  function* (
    ctx: DurableObjectState,
    bindings: TrustedBindings,
    request: Request,
    session: Session,
  ) {
    const { storage } = ctx;
    const { kv } = storage;
    const {
      authority,
      principal,
      rules,
      intent: { action, target },
    } = session;
    const { scope } = target;
    const nomination = rules.rollbackRecovery;
    if (
      action !== "Rollback" ||
      scope !== ctx.id.name ||
      !principal.startsWith("user:") ||
      authority.delegation ||
      nomination?.successor !== principal ||
      !sameTarget(nomination.target, target)
    )
      return deny();

    const state = kv.get("state");
    if (
      kv.get("dispatch") !== true ||
      !Schema.is(Environment.definition.state.cases.recovering)(state) ||
      state.staticScope !== scope ||
      !sameTarget(execution(state), target)
    )
      return deny(409);
    const entry = executionEntry(kv, target);
    if (
      entry?.input.action._tag !== "Rollback" ||
      entry.input.actor !== state.executor ||
      entry.authority.delegation ||
      !state.executor.startsWith("user:") ||
      state.executor === principal
    )
      return deny(409);
    const { generation } = entry.input;
    const reserved = Target.make({ ...target, generation });
    const permitted = (now: number) =>
      nomination.expires > now &&
      !grant(rules, state.executor, "Rollback", reserved, now);
    const writer = checkWriter(kv, bindings, request, scope);
    const recheck = Effect.gen(function* () {
      yield* writer;
      const { now } = yield* checkRollback(
        bindings.CONTROL,
        bindings.STORE,
        session,
        generation,
      );
      if (!permitted(now)) return yield* Effect.fail(deny());
      return now;
    });

    if (!permitted(yield* current(bindings.CONTROL, session))) return deny();
    const saved = rollbackRecovery(kv, target);
    if (
      saved === null ||
      (saved &&
        (saved.original !== state.executor || saved.operator !== principal)) ||
      kv.get("pending") !== undefined
    )
      return deny(409);
    const applied = kv.get("applied");
    if (!Schema.is(Target)(applied)) return deny(409);
    const reply = (receipt: typeof RollbackRecoveryReceipt.Type) =>
      Response.json(
        {
          result: "awaiting-observation",
          target,
          recovery: recoveryAttribution(receipt),
        },
        { headers: { "Cache-Control": "no-store" } },
      );
    if (sameTarget(applied, target)) {
      if (!saved || !(yield* confirmed(bindings, target))) return deny(409);
      yield* writer;
      if (!permitted(yield* current(bindings.CONTROL, session))) return deny();
      return reply(saved);
    }
    const provider = yield* readProvider(bindings.PROVIDER, scope);
    if (
      applied.scope !== scope ||
      applied.generation !== generation ||
      provider.target === null ||
      !sameTarget(provider.target, applied)
    )
      return deny(409);
    const now = yield* recheck;
    const receipt =
      saved ??
      RollbackRecoveryReceipt.make({
        target,
        original: state.executor,
        operator: principal,
        recordedAt: now,
        authority,
      });
    if (!saved) kv.put(rollbackRecoveryKey(target), receipt);
    const delivered = yield* deliver(
      storage,
      bindings,
      state,
      { _tag: "Deliver", target },
      {
        beforeWrite: recheck.pipe(Effect.asVoid),
        beforeAcknowledge: Effect.gen(function* () {
          const pending = kv.get("pending");
          if (!Schema.is(Target)(pending) || !sameTarget(pending, target))
            return yield* Effect.fail(deny(409));
          yield* recheck;
        }),
      },
    );
    return delivered.ok ? reply(receipt) : delivered;
  },
);
