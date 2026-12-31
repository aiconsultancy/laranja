import type { DurableObjectState } from "@cloudflare/workers-types";
import { Clock, Effect, Schema } from "effect";

import {
  authorityTime,
  checkRollback,
  reconciliation,
  current,
  deny,
  type Session,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { deliveryReady } from "./desired.ts";
import { Environment } from "./environment.ts";
import {
  executionEntry,
  reconcileKey,
  matchesRollbackClaim,
  recoveryAttribution,
  rollbackRecovery,
  rollbackRecoveryKey,
  RollbackRecoveryReceipt,
} from "./journal.ts";
import {
  afterPredecessor,
  importedOperations,
  switchJournal,
  checkWriter,
  type TrustedBindings,
} from "./migration.ts";
import { grant } from "./permissions.ts";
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
      state.executor === principal
    )
      return deny(409);
    const { generation } = entry.input;
    const reserved = Target.make({ ...target, generation });
    // A conflicting delegation can block Rollback while the original
    // still has Admin access. Only loss of Admin permits replacement.
    const permitted = (now: number) =>
      nomination.expires > now &&
      !grant(rules, state.executor, "Cancel", reserved, now);
    const writer = checkWriter(kv, bindings, request, scope);
    const clock = yield* Clock.Clock;
    let checked = yield* current(bindings.CONTROL, session);
    if (!permitted(checked)) return deny();
    const saved = rollbackRecovery(kv, target);
    let expected = saved ?? undefined;
    const recheck = Effect.fnUntraced(function* (admission: typeof writer) {
      yield* writer;
      const { now } = yield* checkRollback(
        bindings.CONTROL,
        bindings.STORE,
        session,
        generation,
        admission,
      );
      if (!(checked <= now) || !permitted(now))
        return yield* Effect.fail(deny());
      if (
        kv.get(reconcileKey(target)) !== undefined ||
        !matchesRollbackClaim(kv, target, expected, now) ||
        !afterPredecessor(kv, scope, generation, now, session, expected)
      )
        return yield* Effect.fail(deny(409));
      checked = now;
    });

    if (
      saved === null ||
      (saved &&
        (saved.original !== state.executor ||
          saved.operator !== principal ||
          saved.recordedAt > checked ||
          saved.recordedAt >= saved.authority.expires)) ||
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
      const since = kv.get("appliedAt");
      if (
        !switchJournal(kv, scope, checked, session)?.acknowledged ||
        !saved ||
        !Schema.is(Schema.Natural)(since) ||
        since > checked ||
        !matchesRollbackClaim(kv, target, saved, since) ||
        !reconciliation(kv, target, since, checked) ||
        !(yield* confirmed(bindings, target))
      )
        return deny(409);
      yield* writer;
      if (!permitted(yield* current(bindings.CONTROL, session))) return deny();
      return reply(saved);
    }
    if (
      importedOperations(kv, scope, { now: checked, policy: session })?.has(
        target.operation,
      ) !== false ||
      kv.get(reconcileKey(target)) !== undefined ||
      !afterPredecessor(kv, scope, generation, checked, session, saved)
    )
      return deny(409);
    if (applied.scope !== scope || applied.generation !== generation)
      return deny(409);
    // The claim is durable. Check delivery readiness after the retained
    // archive read and inside the final ownership and policy window.
    const prepare = Effect.gen(function* () {
      const provider = yield* bindings.PROVIDER.read(scope);
      if (
        !provider.target ||
        !sameTarget(provider.target, applied) ||
        !(yield* deliveryReady(bindings.STORE, target, applied))
      )
        return yield* Effect.fail(deny(409));
      yield* writer;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof Response ? error : deny(503),
      ),
    );
    yield* recheck(prepare);
    const commitTime = () => {
      const at = clock.currentTimeMillisUnsafe();
      return permitted(at) ? authorityTime(session, at, checked) : undefined;
    };
    // A claim fences the original operator, even if dispatch never starts.
    const receipt =
      saved ??
      storage.transactionSync(() => {
        const latest = kv.get("applied");
        if (
          kv.get("pending") !== undefined ||
          kv.get(rollbackRecoveryKey(target)) !== undefined ||
          kv.get(reconcileKey(target)) !== undefined ||
          !Schema.is(Target)(latest) ||
          !afterPredecessor(kv, scope, generation, checked, session) ||
          !sameTarget(latest, applied)
        )
          return deny(409);
        const recordedAt = commitTime();
        if (recordedAt === undefined) return deny();
        checked = recordedAt;
        const claim = RollbackRecoveryReceipt.make({
          target,
          original: state.executor,
          operator: principal,
          recordedAt,
          authority,
        });
        kv.put(rollbackRecoveryKey(target), claim);
        return claim;
      });
    if (receipt instanceof Response) return receipt;
    expected = receipt;
    const delivered = yield* deliver(
      storage,
      bindings,
      state,
      { _tag: "Deliver", target },
      {
        beforeWrite: (inspect) =>
          Effect.gen(function* () {
            yield* inspect.pipe(Effect.andThen(writer), recheck);
            const at = commitTime();
            if (at === undefined) return yield* Effect.fail(deny());
            checked = at;
          }),
        beforeAcknowledge: (inspect) =>
          Effect.gen(function* () {
            const pending = kv.get("pending");
            if (!Schema.is(Target)(pending) || !sameTarget(pending, target))
              return yield* Effect.fail(deny(409));
            yield* inspect.pipe(Effect.andThen(writer), recheck);
          }),
        acknowledgementTime: () =>
          afterPredecessor(kv, scope, generation, checked, session, receipt) &&
          matchesRollbackClaim(kv, target, receipt, checked)
            ? commitTime()
            : deny(409),
      },
    );
    return delivered.ok ? reply(receipt) : delivered;
  },
);
