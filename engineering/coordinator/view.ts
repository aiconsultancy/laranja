import type { DurableObjectState } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import {
  EnvironmentInput,
  EnvironmentQuery,
  EnvironmentView,
  ReleaseServingTime,
  releaseServingByHeader,
} from "../../src/hosts/environment-contract.ts";
import { readEvidence } from "../../src/hosts/release-evidence.ts";
import { Generation, State, initialState } from "../../src/release/index.ts";
import {
  authorize,
  checkRelease,
  controlRecord,
  deny,
  Intent,
  Report,
  signedObservation,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { matchesDesired } from "./desired.ts";
import {
  Environment,
  Generation as Base,
  inFlight,
  rollbackPlan,
  Scope,
} from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import {
  type ExecutionReader,
  records,
  rollbackRecovery,
  started,
} from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { Rules, active, grant } from "./permissions.ts";
import { platformProjection } from "./platform.ts";
import {
  ActiveCandidate,
  activeCandidateKey,
  staticPlan,
  verifyRetained,
} from "./proof.ts";
import { snapshot } from "./snapshot.ts";
import { execution } from "./worker.ts";

type Model = typeof Environment.definition.state.Type;
type Delivery = typeof Target.Type;
type Host = {
  ctx: DurableObjectState;
  bindings: TrustedBindings;
  request: Request;
};
const strict = { onExcessProperty: "error" } as const;
const unavailable = () => deny(503);
const refused = () => deny();
const conflict = () => deny(409);
const sameTarget = Schema.toEquivalence(Target);
const sameInput = Schema.toEquivalence(EnvironmentInput);
const decodeApplied = Schema.decodeUnknownEffect(Schema.NullOr(Target), strict);
const decodePending = Schema.decodeUnknownEffect(Target, strict);
const json = (value: unknown) =>
  Response.json(value, { headers: { "Cache-Control": "no-store" } });
export function validApplied(
  kv: ExecutionReader,
  state: Model,
  applied: Delivery | null,
) {
  const active = inFlight(state) ? execution(state) : null;
  if (applied && active && sameTarget(applied, active)) return true;
  const generation = state.generation - (active ? 1 : 0);
  if (!applied) return generation === 0 && state.live === null && !state.failed;
  if (applied.generation !== generation) return false;
  // A failed observation leaves the last verified release in state.live.
  return state.failed
    ? started(kv, applied)
    : applied.plan.release === state.live &&
        applied.plan.evidence === state.liveEvidence;
}

const observedTarget = Effect.fnUntraced(function* (
  bindings: TrustedBindings,
  scope: typeof Scope.Type,
  applied: Delivery | null,
  pending: Delivery | undefined,
) {
  const { target } = yield* bindings.PROVIDER.read(scope).pipe(
    Effect.mapError(unavailable),
  );
  if (target === null && applied === null) return null;
  if (target && applied && sameTarget(applied, target)) return target;
  // A lost reply can leave the pending target live. Confirm its desired
  // pointer and manifest before using it, without acknowledging the switch.
  if (
    target &&
    pending &&
    sameTarget(pending, target) &&
    (yield* matchesDesired(bindings.STORE, target).pipe(
      Effect.mapError(unavailable),
    ))
  )
    return target;
  return yield* Effect.fail(unavailable());
});

const readState = Effect.fnUntraced(function* (
  { ctx, bindings }: Host,
  source: "provider" | "serving",
) {
  const scope = yield* Schema.decodeUnknownEffect(Scope)(ctx.id.name).pipe(
    Effect.mapError(refused),
  );
  const { kv } = ctx.storage;
  const raw = kv.get("state");
  const rawApplied = kv.get("applied");
  const rawAppliedAt = kv.get("appliedAt");
  const rawPending = kv.get("pending");
  if (
    raw === undefined &&
    (rawApplied !== undefined || rawPending !== undefined)
  )
    return yield* Effect.fail(unavailable());
  const state = yield* Schema.decodeUnknownEffect(Environment.definition.state)(
    raw === undefined ? snapshot(scope, initialState) : raw,
    strict,
  ).pipe(Effect.mapError(unavailable));
  if (
    state.staticScope !== scope ||
    (state._tag !== "idle" && state.scope !== scope)
  )
    return yield* Effect.fail(unavailable());
  const applied =
    raw === undefined
      ? null
      : yield* decodeApplied(rawApplied).pipe(Effect.mapError(unavailable));
  if ((applied && applied.scope !== scope) || !validApplied(kv, state, applied))
    return yield* Effect.fail(unavailable());
  const pending =
    rawPending === undefined
      ? undefined
      : yield* decodePending(rawPending).pipe(Effect.mapError(unavailable));
  if (
    pending &&
    (!inFlight(state) ||
      pending.scope !== scope ||
      !sameTarget(pending, execution(state)) ||
      (applied && applied.generation >= pending.generation))
  ) {
    return yield* Effect.fail(unavailable());
  }
  // Deliver journals pending before it can switch the provider, then clears
  // it atomically with applied. With no pending switch, static serving needs
  // only the durable acknowledgement from the sole writer.
  const target =
    source === "provider" || pending
      ? yield* observedTarget(bindings, scope, applied, pending)
      : applied;
  if (target === null)
    return {
      state,
      scope,
      serving: initialState,
      target,
      servingBy: undefined,
    };
  const retained =
    target.plan.release === state.live
      ? state.previous
      : { release: state.live, evidence: state.liveEvidence };
  const serving = yield* Schema.decodeUnknownEffect(State)({
    generation: target.generation,
    current: target.plan.release,
    currentEvidence: target.plan.evidence,
    previous: retained?.release ?? null,
    ...(retained?.evidence ? { previousEvidence: retained.evidence } : {}),
  }).pipe(Effect.mapError(unavailable));
  const servingBy =
    applied &&
    !pending &&
    sameTarget(applied, target) &&
    Schema.is(ReleaseServingTime)(rawAppliedAt)
      ? rawAppliedAt
      : undefined;
  return { state, scope, serving, target, servingBy };
});

const reader = Effect.fnUntraced(function* (
  { bindings, request }: Host,
  scope: typeof Scope.Type,
) {
  const key = scope + "/rules";
  const record = yield* controlRecord(bindings.CONTROL, key);
  const rules = yield* Schema.decodeEffect(Schema.fromJsonString(Rules))(
    record.text,
    strict,
  ).pipe(Effect.mapError(refused));
  const project = rules.policy.changeScope;
  if (
    rules.scope !== scope ||
    !project ||
    scope !==
      [project.organizationId, project.projectId, "production"].join("/")
  )
    return yield* Effect.fail(deny());
  const { principal, expires, allowed } = yield* authenticatedActor(
    rules.policy,
    request,
  );
  const now = yield* Clock.currentTimeMillis;
  if (!allowed("read") || !allowed("status") || !active(rules, principal, now))
    return yield* Effect.fail(deny());
  const recheck = Effect.gen(function* () {
    const latest = yield* controlRecord(bindings.CONTROL, key);
    const at = yield* Clock.currentTimeMillis;
    if (
      latest.version !== record.version ||
      expires <= at ||
      !active(rules, principal, at)
    )
      return yield* Effect.fail(deny());
  });
  return { rules, principal, now, recheck };
});
type Reader = Effect.Success<ReturnType<typeof reader>>;
const nomination = Effect.fnUntraced(function* (
  bindings: TrustedBindings,
  scope: typeof Scope.Type,
  state: Model,
) {
  const record = yield* controlRecord(
    bindings.CONTROL,
    activeCandidateKey(scope),
  );
  const current = yield* Schema.decodeEffect(
    Schema.fromJsonString(ActiveCandidate),
  )(record.text, strict);
  if (
    current.scope !== scope ||
    current.generation !== state.generation ||
    current.receipt.artifactDigest === String(state.live)
  )
    return yield* Effect.fail(conflict());
  return yield* staticPlan(
    {
      action: "promote",
      key: current.receipt.key,
      candidateHead: current.currentHead,
      generation: Generation.make(current.generation),
      evidence: current.evidence,
    },
    current.receipt.artifactDigest,
  );
});
function pending(state: Exclude<Model, { _tag: "idle" }>) {
  const { scope, operation, plan, generation } = state;
  return Target.make({
    scope,
    operation,
    plan,
    generation: inFlight(state) ? Base.make(generation - 1) : generation,
  });
}
const options = Effect.fnUntraced(function* (
  host: Host,
  who: Reader,
  state: Model,
) {
  const { bindings, ctx, request } = host;
  const { rules, principal, now } = who;
  const scope = rules.scope;
  const offers: (typeof Intent.Type)[] = [];
  const offer = (
    action: typeof Intent.Type.action,
    target: typeof Target.Type,
  ) => {
    if (grant(rules, principal, action, target, now))
      offers.push({ action, target });
  };
  const propose = Effect.fnUntraced(function* (
    action: "Request" | "Approve",
    target: typeof Target.Type,
  ) {
    const session = yield* authorize(bindings.CONTROL, request, {
      action,
      target,
    });
    yield* checkRelease(
      ctx.storage.kv,
      bindings.CONTROL,
      bindings.STORE,
      session,
    );
    offer(action, target);
  });
  if (state._tag === "idle") {
    const count = ctx.storage.kv.get("count") ?? 0;
    if (!Schema.is(Schema.Natural)(count))
      return yield* Effect.fail(unavailable());
    const next = (plan: typeof Target.Type.plan) =>
      Target.make({
        scope,
        generation: state.generation,
        plan,
        operation: Target.fields.operation.make(
          "release-" + count + "-" + plan.id.slice(0, 32),
        ),
      });
    const plan = yield* nomination(bindings, scope, state).pipe(
      Effect.orElseSucceed(() => undefined),
    );
    if (plan) yield* propose("Request", next(plan)).pipe(Effect.ignore);
    const recovery = rollbackPlan(state);
    if (
      recovery &&
      (yield* Effect.isSuccess(
        verifyRetained(
          bindings.STORE,
          recovery.release,
          recovery.evidence,
          state.generation,
        ),
      ))
    )
      offer("Rollback", next(recovery));
    return { offers, evidence: plan?.evidence ?? state.liveEvidence };
  }
  const target = pending(state);
  if (inFlight(state)) {
    if (
      state.executor === principal &&
      !sameApplied(host, state) &&
      rollbackRecovery(ctx.storage.kv, execution(state)) === undefined
    )
      offer("Deliver", target);
  } else {
    if (state._tag === "reserved" && state.requester !== principal)
      yield* propose("Approve", target).pipe(Effect.ignore);
    offer("Cancel", target);
  }
  return { offers, evidence: target.plan.evidence };
});
function sameApplied(host: Host, state: Model) {
  const target = host.ctx.storage.kv.get("applied");
  return Schema.is(Target)(target) && target.generation === state.generation;
}
const health = Effect.fnUntraced(function* (
  host: Host,
  who: Reader,
  target: typeof Target.Type | null,
) {
  if (!target) return;
  const record = yield* controlRecord(
    host.bindings.CONTROL,
    target.scope + "/observation",
  );
  const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(
    record.text,
    strict,
  );
  if (
    signedObservation(
      host.ctx.storage.kv,
      who.rules,
      target,
      report,
      yield* Clock.currentTimeMillis,
    )
  )
    return report;
  return undefined;
});
const project = Effect.fnUntraced(function* (host: Host) {
  const { state, scope, serving, target } = yield* readState(host, "provider");
  const who = yield* reader(host, scope);
  const { offers, evidence } = yield* options(host, who, state);
  const proof = evidence
    ? yield* readEvidence(host.bindings.STORE, evidence).pipe(
        Effect.orElseSucceed(() => undefined),
      )
    : undefined;
  const { kv } = host.ctx.storage;
  const rows = kv.get("state") === undefined ? [] : records(kv, scope, true);
  if (!Array.isArray(rows)) return yield* Effect.fail(unavailable());
  const history = rows
    .reverse()
    .map(({ operation, result, actor, delegator, generation }) => ({
      operation,
      result,
      actor,
      ...(delegator ? { delegator } : {}),
      generation,
    }));
  const observed = yield* health(host, who, target).pipe(
    Effect.orElseSucceed(() => undefined),
  );
  const platform = yield* platformProjection(host.ctx, host.bindings);
  const view = yield* Schema.decodeEffect(EnvironmentView)({
    ...(platform ? { platform } : {}),
    scope,
    generation: state.generation,
    current: serving.current,
    previous: serving.previous,
    changeId: proof?.receipt.changeId ?? null,
    candidate: proof?.selection?.candidateId ?? null,
    evidence: evidence ?? null,
    phase: state._tag,
    ...(observed ? { observedAt: observed.observedAt } : {}),
    health: observed ? (observed.healthy ? "healthy" : "unhealthy") : "unknown",
    blockers: offers.length
      ? []
      : [
          state._tag === "idle"
            ? "No eligible release action. Check the selection, evidence and your permissions."
            : "Waiting for the next authorised participant.",
        ],
    actions: offers.map(({ action, target: t }) => ({
      action,
      operation: t.operation,
      generation: t.generation,
      planId: t.plan.id,
      ...(action === "Rollback" ||
      (state._tag === "recovering" && action === "Deliver")
        ? { recovery: { artifact: t.plan.release, evidence: t.plan.id } }
        : {}),
    })),
    history,
  }).pipe(Effect.mapError(unavailable));
  yield* who.recheck;
  return { view, offers };
});
export const statusRequest = Effect.fnUntraced(function* (host: Host) {
  const { scope, serving, servingBy } = yield* readState(host, "provider");
  const actor = yield* reader(host, scope);
  const activeWriter =
    servingBy !== undefined &&
    (yield* checkWriter(
      host.ctx.storage.kv,
      host.bindings,
      host.request,
      scope,
    ).pipe(
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    ));
  yield* actor.recheck;
  if (servingBy === undefined || !activeWriter) return json(serving);
  return Response.json(serving, {
    headers: {
      "Cache-Control": "no-store",
      [releaseServingByHeader]: String(servingBy),
    },
  });
});
export const servingRequest = Effect.fnUntraced(function* (host: Host) {
  return json((yield* readState(host, "serving")).serving);
});
export const environmentRequest = Effect.fnUntraced(function* (
  host: Host,
  body: string,
  execute: (intent: typeof Intent.Type) => Effect.Effect<Response, Response>,
) {
  const value = yield* Schema.decodeEffect(
    Schema.fromJsonString(Schema.Union([EnvironmentInput, EnvironmentQuery])),
  )(body, strict).pipe(Effect.mapError(() => deny(400)));
  const { view, offers } = yield* project(host);
  if (!Schema.is(EnvironmentInput)(value)) return json(view);
  const selected = offers[view.actions.findIndex((a) => sameInput(a, value))];
  if (!selected) return deny(409);
  const result = yield* execute(selected);
  if (!result.ok) return result;
  const text = yield* Effect.tryPromise({
    try: () => result.text(),
    catch: unavailable,
  });
  if (
    Option.isSome(
      Schema.decodeOption(
        Schema.fromJsonString(Schema.Struct({ reason: Schema.String })),
      )(text),
    )
  )
    return deny(409);
  return json((yield* project(host)).view);
});
