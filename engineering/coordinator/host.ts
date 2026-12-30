import type { DurableObjectState } from "@cloudflare/workers-types";
import { Clock, Effect, Schema } from "effect";

import { initialState } from "../../src/release/index.ts";
import {
  authorityTime,
  authorize,
  checkRelease,
  checkRollback,
  current,
  deny,
  Intent,
  observation,
  observationWindowMs,
  refreshObservation,
  Report,
  replay,
  type Session,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { canPrepareDelivery } from "./desired.ts";
import { Change, Environment, inFlight, rollbackPlan } from "./environment.ts";
import { history } from "./history.ts";
import { recoveryHoldKey, rollbackRecovery, started } from "./journal.ts";
import {
  afterPredecessor,
  approveOrder,
  switchJournal,
  canSeed,
  checkWriter,
  handoverReceipt,
  importStatus,
  importedOperations,
  migrate,
  type TrustedBindings,
} from "./migration.ts";
import { platformPreflight } from "./platform.ts";
import { reconcile } from "./reconcile.ts";
import { resumeRollback } from "./rollback-recovery.ts";
import {
  environmentRequest,
  servingRequest,
  statusRequest,
  validApplied,
} from "./view.ts";
import { confirmed, decide, deliver, execution, seed } from "./worker.ts";

const sameTarget = Schema.toEquivalence(Schema.NullOr(Target));
const samePlan = Schema.toEquivalence(Target.fields.plan);
const command = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  session: Session,
  writer: Effect.Effect<void, Response>,
  state: typeof Environment.definition.state.Type | undefined,
) {
  const { storage } = ctx;
  const { kv } = storage;
  const {
    intent: { action, target },
    principal,
    authority,
  } = session;
  const control = bindings.CONTROL;
  if (action === "Deliver") {
    if (
      !state ||
      !inFlight(state) ||
      state.executor !== principal ||
      rollbackRecovery(kv, execution(state)) !== undefined ||
      !started(kv, execution(state), state.executor) ||
      target.generation + 1 !== state.generation
    )
      return deny(409);
    // Checking a historical switch is read-only. Revalidate every side effect
    // independently, including a retry after the desired pointer advanced.
    const clock = yield* Clock.Clock;
    let checked = yield* current(control, session);
    if (!switchJournal(kv, target.scope, checked, session)) return deny(409);
    const recheck = Effect.fnUntraced(function* (inspect: typeof writer) {
      // Start may predate a loss of Import custody. Recheck before any
      // external write, but allow readback of an already landed switch.
      if (
        importedOperations(kv, target.scope, {
          now: checked,
          policy: session,
        })?.has(target.operation) === undefined
      )
        return yield* Effect.fail(deny(409));
      yield* writer;
      const admission = Effect.andThen(inspect, writer);
      const proof: { now: number; validAt?: (at: number) => boolean } =
        state._tag === "recovering"
          ? yield* checkRollback(
              control,
              bindings.STORE,
              session,
              target.generation,
              admission,
            )
          : yield* checkRelease(
              kv,
              control,
              bindings.STORE,
              session,
              admission,
            );
      if (!(checked <= proof.now)) return yield* Effect.fail(deny());
      if (
        !afterPredecessor(
          kv,
          target.scope,
          target.generation,
          proof.now,
          session,
        )
      )
        return yield* Effect.fail(deny(409));
      // Replaying the journal can outlive a session, participant or proof.
      const at = authorityTime(
        session,
        clock.currentTimeMillisUnsafe(),
        proof.now,
      );
      if (at === undefined || (proof.validAt && !proof.validAt(at)))
        return yield* Effect.fail(deny());
      checked = at;
    });
    return yield* deliver(
      storage,
      bindings,
      state,
      { _tag: "Deliver", target: { ...target, generation: state.generation } },
      {
        beforeWrite: recheck,
        // The provider may already serve the exact pending target. No
        // new dispatch means no dependency on the original archive.
        beforeAcknowledge: (inspect) =>
          Effect.gen(function* () {
            checked = yield* current(control, session, {
              writer: Effect.andThen(inspect, writer),
              started: checked,
            });
          }),
        acknowledgementTime: () =>
          afterPredecessor(
            kv,
            target.scope,
            target.generation,
            checked,
            session,
          )
            ? authorityTime(session, clock.currentTimeMillisUnsafe(), checked)
            : deny(409),
      },
    );
  }
  let now: number;
  let proofValid: ((at: number) => boolean) | undefined;
  let facts: typeof Change.Encoded.action;
  let admission = writer;
  if (action === "Start" || action === "Rollback") {
    const applied = kv.get("applied");
    if (
      !state ||
      target.generation !== state.generation ||
      kv.get("pending") !== undefined ||
      !Schema.is(Schema.NullOr(Target))(applied) ||
      (applied && applied.scope !== target.scope) ||
      !validApplied(kv, state, applied) ||
      !afterPredecessor(
        kv,
        target.scope,
        target.generation,
        yield* Clock.currentTimeMillis,
        session,
      )
    )
      return deny(409);
    // SQLite is serialized for this command. Sample the external predecessor
    // and manifest after the proof, inside the same policy window as ownership.
    admission = Effect.gen(function* () {
      const current = yield* bindings.PROVIDER.read(target.scope);
      if (
        !sameTarget(current.target, applied) ||
        !(yield* canPrepareDelivery(bindings.STORE, target, applied))
      )
        return yield* Effect.fail(deny(409));
      yield* writer;
    }).pipe(
      Effect.mapError((error) =>
        error instanceof Response ? error : deny(503),
      ),
    );
  }
  if (action === "Rollback") {
    const plan = state && rollbackPlan(state);
    if (!plan || !samePlan(plan, target.plan)) return deny(409);
    const checked = yield* checkRollback(
      control,
      bindings.STORE,
      session,
      target.generation,
      admission,
    );
    now = checked.now;
    facts = { _tag: "Rollback", proof: checked.proof, artifactVerified: true };
  } else if (action === "Observe") {
    if (
      !state ||
      !inFlight(state) ||
      kv.get("pending") !== undefined ||
      !(yield* confirmed(bindings, execution(state)))
    )
      return deny(409);
    const report = yield* observation(kv, control, session);
    now = report.now;
    if (!switchJournal(kv, target.scope, now, session)?.acknowledged)
      return deny(409);
    facts = {
      _tag: "Observe",
      healthy: report.healthy,
      observedAt: report.observedAt,
      fresh: true,
    };
  } else if (action === "Cancel") {
    now = yield* current(control, session);
    facts = { _tag: "Cancel" };
  } else {
    const checked = yield* checkRelease(
      kv,
      control,
      bindings.STORE,
      session,
      admission,
    );
    now = checked.now;
    proofValid = checked.validAt;
    switch (action) {
      case "Request":
        facts = { _tag: "Request", proof: checked.proof, compatible: true };
        break;
      case "Approve":
        facts = { _tag: "Approve", fresh: true };
        break;
      case "Start":
        facts = {
          _tag: "Start",
          fresh: true,
          compatible: true,
          requesterGranted: true,
          approverGranted: true,
        };
        break;
    }
  }
  const input = yield* Schema.decodeEffect(Change)({
    ...target,
    _tag: "Change",
    actor: principal,
    action: facts,
    allowed: true,
  });
  const clock = yield* Clock.Clock;
  // Sample inside SQLite, including after the first seed. Neither command
  // decoding nor opening the transaction can extend an admission deadline.
  const submit = (model: typeof Environment.definition.state.Type) => {
    const at = authorityTime(session, clock.currentTimeMillisUnsafe(), now);
    if (at === undefined || (proofValid && !proofValid(at))) return deny();
    if (
      facts._tag === "Observe" &&
      (facts.observedAt === undefined ||
        at - facts.observedAt > observationWindowMs)
    )
      return deny(409);
    return decide(kv, model, input, authority, at);
  };
  if (state)
    return storage.transactionSync(() => {
      const reply = submit(state);
      return replay(kv, session) ?? reply;
    });

  // Even a domain rejection can return HTTP 200. Only a signed journal
  // receipt permits the first seed to commit alongside its reservation.
  return yield* Effect.try({
    try: () =>
      storage.transactionSync(() => {
        if (action !== "Request" || !canSeed(kv, bindings)) return deny(409);
        const fresh = seed(kv, target.scope, initialState, true);
        if (!fresh.ok) throw fresh;
        const initial = kv.get("state");
        if (
          !Schema.is(Environment.definition.state)(initial) ||
          initial.staticScope !== target.scope
        )
          throw deny(500);
        const reply = submit(initial);
        const receipt = replay(kv, session);
        if (!receipt?.ok) throw receipt ?? reply;
        return receipt;
      }),
    catch: (error) => (error instanceof Response ? error : deny(503)),
  }).pipe(
    // A domain refusal rolls the transaction back but remains a reply.
    // The environment adapter translates its reason to a conflict.
    Effect.catchIf((reply) => reply.ok, Effect.succeed),
  );
});

const Recovery = Schema.Struct({
  action: Schema.Literals([
    "Reconcile",
    "ResumeRollback",
    "History",
    "Rebuild",
  ]),
  target: Target,
});
const strict = { onExcessProperty: "error" } as const;
const decodeRecovery = Schema.decodeEffect(
  Schema.fromJsonString(Recovery),
  strict,
);
const decodeIntent = Schema.decodeEffect(Schema.fromJsonString(Intent), strict);

const decodeRefresh = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      target: Target,
      observedAt: Report.fields.observedAt,
    }),
  ),
  strict,
);
const refresh = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  body: string,
) {
  const input = yield* decodeRefresh(body).pipe(
    Effect.mapError(() => deny(400)),
  );
  const { target } = input;
  if (target.scope !== ctx.id.name) return deny();
  const session = yield* authorize(bindings.CONTROL, request, {
    action: "Observe",
    target,
  });
  const { kv } = ctx.storage;
  if (
    kv.get("pending") !== undefined ||
    !started(kv, target) ||
    !(yield* confirmed(bindings, target))
  )
    return deny(409);
  yield* checkWriter(kv, bindings, request, target.scope);
  const report = yield* observation(kv, bindings.CONTROL, session);
  if (
    report.observedAt !== input.observedAt ||
    !switchJournal(kv, target.scope, report.now, session)
  )
    return deny(409);
  const clock = yield* Clock.Clock;
  return ctx.storage.transactionSync(() => {
    const at = authorityTime(
      session,
      clock.currentTimeMillisUnsafe(),
      report.now,
    );
    if (at === undefined) return deny();
    if (
      at - report.observedAt > observationWindowMs ||
      !refreshObservation(kv, session, report, at)
    )
      return deny(409);
    return Response.json(input, { headers: { "Cache-Control": "no-store" } });
  });
});

const recover = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  body: string,
) {
  const { action, target } = yield* decodeRecovery(body).pipe(
    Effect.mapError(() => deny(400)),
  );
  if (target.scope !== ctx.id.name) return deny();
  // Reuse existing permission checks without applying a domain decision.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: action === "ResumeRollback" ? "Rollback" : "Cancel",
    target,
  });
  switch (action) {
    case "ResumeRollback":
      return yield* resumeRollback(ctx, bindings, request, session);
    case "Reconcile":
      return yield* reconcile(ctx, bindings, request, session);
    case "History":
    case "Rebuild":
      return yield* history(ctx, bindings, session, action);
  }
});

export { recoveryHoldKey };

const run = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
) {
  const path = new URL(request.url).pathname;
  // Only the isolated recovery rehearsal can set this stop. A malformed
  // record still fences admission, delivery, platform and handover writes.
  if (path !== "/_serving" && ctx.storage.kv.get(recoveryHoldKey) !== undefined)
    return deny(409);
  if (path === "/_handover") return yield* migrate(ctx, bindings, request);
  if (path === "/_handover-approval")
    return yield* approveOrder(ctx, bindings, request);
  if (path === "/_handover-receipt")
    return yield* handoverReceipt(ctx, bindings, request);
  if (path === "/_import-status")
    return yield* importStatus(ctx, bindings, request);
  const body = yield* Effect.tryPromise({
    try: () => request.text(),
    catch: () => deny(400),
  });
  if (path === "/_recovery")
    return yield* recover(ctx, bindings, request, body);
  if (path === "/_observation")
    return yield* refresh(ctx, bindings, request, body);
  if (path === "/_platform")
    return yield* platformPreflight(ctx, bindings, request, body);
  const host = { ctx, bindings, request };
  if (path === "/_status") return yield* statusRequest(host);
  if (path === "/_serving") return yield* servingRequest(host);
  if (path === "/_environment")
    return yield* environmentRequest(host, body, (intent) =>
      execute(ctx, bindings, request, intent).pipe(
        Effect.mapError((e) => (e instanceof Response ? e : deny(503))),
      ),
    );
  const intent = yield* decodeIntent(body).pipe(
    Effect.mapError(() => deny(400)),
  );
  return yield* execute(ctx, bindings, request, intent);
});
const execute = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  intent: typeof Intent.Type,
) {
  const { scope } = intent.target;
  if (scope !== ctx.id.name) return deny();
  const session = yield* authorize(bindings.CONTROL, request, intent);
  const { storage } = ctx;
  const { kv } = storage;
  const saved = kv.get("state");
  if (saved === undefined) {
    // A denied writer, orphaned execution or damaged installation must
    // leave the environment available for the real handover.
    if (intent.action !== "Request" || !canSeed(kv, bindings)) return deny(409);
  } else {
    if (
      !Schema.is(Environment.definition.state)(saved) ||
      saved.staticScope !== scope
    )
      return deny(500);
    const prior = replay(kv, session);
    if (prior) {
      yield* current(bindings.CONTROL, session);
      return prior;
    }
  }
  const writer = checkWriter(kv, bindings, request, scope);
  yield* writer;
  // Legacy admissions remain replayable and cancellable. Never advance
  // a reservation into a switch the provider may already have consumed.
  if (
    (intent.action === "Request" ||
      intent.action === "Rollback" ||
      intent.action === "Approve" ||
      intent.action === "Start") &&
    importedOperations(kv, scope, {
      now: yield* Clock.currentTimeMillis,
      policy: session,
    })?.has(intent.target.operation) !== false
  )
    return deny(409);
  return yield* command(ctx, bindings, session, writer, saved);
});

// This private rehearsal binds only the authenticated entrypoint. Clients
// cannot seed authority, set actor/grant/proof fields or inject stop points.
export class TrustedHost {
  readonly ctx: DurableObjectState;
  readonly bindings: TrustedBindings;
  constructor(ctx: DurableObjectState, bindings: TrustedBindings) {
    this.ctx = ctx;
    this.bindings = bindings;
  }
  protected signedResponse(request: Request) {
    return run(this.ctx, this.bindings, request).pipe(
      Effect.match({
        onFailure: (error) => (error instanceof Response ? error : deny(503)),
        onSuccess: (response) => response,
      }),
    );
  }
  fetch(request: Request) {
    if (request.method !== "POST") return deny(405);
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(this.signedResponse(request)),
    );
  }
}
