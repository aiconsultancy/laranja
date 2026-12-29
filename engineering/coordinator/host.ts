import type { DurableObjectState } from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { initialState } from "../../src/release/index.ts";
import {
  authorize,
  checkRelease,
  checkRollback,
  current,
  deny,
  Intent,
  observation,
  refreshObservation,
  Report,
  replay,
  type Session,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { Change, Environment, inFlight, rollbackPlan } from "./environment.ts";
import { approveOrder } from "./handover-approval.ts";
import { history } from "./history.ts";
import { rollbackRecovery, started } from "./journal.ts";
import {
  checkWriter,
  hasImport,
  handoverReceipt,
  importStatus,
  migrate,
  type TrustedBindings,
} from "./migration.ts";
import { platformPreflight } from "./platform.ts";
import { reconcile } from "./reconcile.ts";
import { resumeRollback } from "./rollback-recovery.ts";
import { environmentRequest, servingRequest, statusRequest } from "./view.ts";
import { confirmed, decide, deliver, execution, seed } from "./worker.ts";

const samePlan = Schema.toEquivalence(Target.fields.plan);
const command = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  session: Session,
  writer: Effect.Effect<void, Response>,
  state: typeof Environment.definition.state.Type,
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
      !inFlight(state) ||
      state.executor !== principal ||
      rollbackRecovery(kv, execution(state)) !== undefined ||
      !started(kv, execution(state)) ||
      target.generation + 1 !== state.generation
    )
      return deny(409);
    // Checking a historical switch is read-only. Revalidate every side effect
    // independently, including a retry after the desired pointer advanced.
    const recheck = writer.pipe(
      Effect.andThen(
        state._tag === "recovering"
          ? checkRollback(control, bindings.STORE, session)
          : checkRelease(kv, control, bindings.STORE, session),
      ),
      Effect.asVoid,
    );
    yield* current(control, session);
    return yield* deliver(
      storage,
      bindings,
      state,
      { _tag: "Deliver", target: { ...target, generation: state.generation } },
      { beforeWrite: recheck },
    );
  }
  let now: number;
  let facts: typeof Change.Encoded.action;
  if (action === "Rollback") {
    const plan = rollbackPlan(state);
    const applied = kv.get("applied");
    if (
      !plan ||
      !samePlan(plan, target.plan) ||
      target.generation !== state.generation ||
      kv.get("pending") !== undefined ||
      !Schema.is(Target)(applied) ||
      applied.scope !== target.scope ||
      applied.generation !== state.generation ||
      (!state.failed &&
        (applied.plan.release !== state.live ||
          applied.plan.evidence !== state.liveEvidence)) ||
      !(yield* confirmed(bindings, applied))
    )
      return deny(409);
    const checked = yield* checkRollback(control, bindings.STORE, session);
    now = checked.now;
    facts = { _tag: "Rollback", proof: checked.proof, artifactVerified: true };
  } else if (action === "Observe") {
    if (!inFlight(state) || !(yield* confirmed(bindings, execution(state))))
      return deny(409);
    const report = yield* observation(kv, control, session);
    now = report.now;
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
    const checked = yield* checkRelease(kv, control, bindings.STORE, session);
    now = checked.now;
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
  return storage.transactionSync(() => {
    const reply = decide(kv, state, input, authority, now);
    return replay(kv, session) ?? reply;
  });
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
    !refreshObservation(kv, session, report)
  )
    return deny(409);
  return Response.json(input, { headers: { "Cache-Control": "no-store" } });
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

export const recoveryHoldKey = "recovery:hold";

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
  if (kv.get("state") === undefined) {
    if (
      bindings.HANDOVER !== undefined ||
      hasImport(kv) ||
      intent.action !== "Request"
    )
      return deny(409);
    const fresh = storage.transactionSync(() =>
      seed(kv, scope, initialState, true),
    );
    if (!fresh.ok) return fresh;
  }
  const state = kv.get("state");
  if (
    !Schema.is(Environment.definition.state)(state) ||
    state.staticScope !== scope
  )
    return deny(500);
  const prior = replay(kv, session);
  if (prior) {
    yield* current(bindings.CONTROL, session);
    return prior;
  }
  const writer = checkWriter(kv, bindings, request, scope);
  yield* writer;
  return yield* command(ctx, bindings, session, writer, state);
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
  fetch(request: Request) {
    if (request.method !== "POST") return deny(405);
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        run(this.ctx, this.bindings, request).pipe(
          Effect.match({
            onFailure: (error) =>
              error instanceof Response ? error : deny(503),
            onSuccess: (response) => response,
          }),
        ),
      ),
    );
  }
}
