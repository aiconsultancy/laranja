import {
  Aggregate,
  Command,
  Event,
  Model,
  Rejection,
} from "@alchemy.run/domain";
import { Schema } from "effect";

import { EvidenceId, Principal, Receipt } from "../../src/release/index.ts";

const slug = "[a-z][a-z0-9-]{0,62}";
export const Scope = Schema.String.check(
  Schema.isPattern(new RegExp(`^${slug}/${slug}/${slug}$`)),
).pipe(Schema.brand("TrialEnvironmentScope"));
const identifier = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
);
const OperationId = identifier.pipe(Schema.brand("TrialOperationId"));
export const CommandId = identifier.pipe(Schema.brand("TrialCommandId"));
const reference = Schema.String.check(
  Schema.isPattern(/^(?:[a-z][a-z0-9-]{0,62}|[a-f0-9]{64})$/),
);
export const ReleaseId = reference.pipe(Schema.brand("TrialReleaseId"));
const PlanId = reference.pipe(Schema.brand("TrialPlanId"));
export const Generation = Schema.Natural.pipe(Schema.brand("TrialGeneration"));
const Plan = Schema.Struct({
  release: ReleaseId,
  id: PlanId,
  evidence: Schema.optionalKey(EvidenceId),
  kind: Schema.optionalKey(Schema.Literal("static")),
});
const samePlan = Schema.toEquivalence(Plan);

export function isRollback(plan: typeof Plan.Type) {
  return (
    plan.kind === "static" &&
    plan.evidence !== undefined &&
    plan.id === PlanId.make(plan.evidence)
  );
}

// Only a verified static pointer can supply a one-step rollback target.
const Retained = Schema.Struct({ release: ReleaseId, evidence: EvidenceId });
// Derived by the trusted host from a separately loaded, digest-checked
// evidence record. A release pointer or proposed plan cannot supply these facts.
const StaticProof = Schema.Struct({
  promotionId: PlanId,
  id: EvidenceId,
  release: Receipt.fields.artifactDigest,
  generation: Generation,
  verifier: Principal,
});
const current = {
  staticScope: Schema.optionalKey(Scope),
  generation: Generation,
  live: Schema.NullOr(ReleaseId),
  liveEvidence: Schema.optionalKey(EvidenceId),
  previous: Schema.optionalKey(Retained),
  failed: Schema.optionalKey(Schema.Literal(true)),
};
const reservation = {
  verifier: Schema.optionalKey(Principal),
  scope: Scope,
  operation: OperationId,
  requester: Principal,
  plan: Plan,
};
const approved = { ...current, ...reservation, approver: Principal };
const recovery = {
  scope: Scope,
  operation: OperationId,
  plan: Plan,
  verifier: Principal,
  executor: Principal,
};
const State = Schema.TaggedUnion({
  idle: current,
  reserved: { ...current, ...reservation },
  approved,
  executing: { ...approved, executor: Principal },
  recovering: { ...current, ...recovery },
});

const Action = Schema.TaggedUnion({
  Cancel: {},
  Rollback: { artifactVerified: Schema.Boolean, proof: StaticProof },
  Request: {
    compatible: Schema.Boolean,
    proof: Schema.optionalKey(StaticProof),
  },
  Approve: { fresh: Schema.Boolean },
  Start: {
    fresh: Schema.Boolean,
    compatible: Schema.Boolean,
    requesterGranted: Schema.Boolean,
    approverGranted: Schema.Boolean,
  },
  Observe: {
    fresh: Schema.Boolean,
    healthy: Schema.Boolean,
    observedAt: Schema.optionalKey(
      Schema.Natural.pipe(Schema.brand("AcceptedObservationTime")),
    ),
  },
});

class Reserved extends Event("Reserved", reservation) {}
class Approved extends Event("Approved", { approver: Principal }) {}
class Executing extends Event("Executing", {
  generation: Generation,
  executor: Principal,
}) {}
class Cancelled extends Event("Cancelled", {}) {}
class RecoveryStarted extends Event("RecoveryStarted", {
  ...recovery,
  generation: Generation,
}) {}
class Observed extends Event("Observed", { healthy: Schema.Boolean }) {}
class Denied extends Rejection("Denied", {
  reason: Schema.Literals([
    "denied",
    "busy",
    "stale",
    "incompatible",
    "phase",
    "drift",
    "self",
    "exhausted",
    "no-target",
    "already-current",
  ]),
}) {}

export class Change extends Command("Change", {
  input: {
    scope: Scope,
    operation: OperationId,
    actor: Principal,
    generation: Generation,
    plan: Plan,
    allowed: Schema.Boolean,
    action: Action,
  },
  events: [Reserved, Approved, Executing, Observed, Cancelled, RecoveryStarted],
  rejects: [Denied],
  reply: {
    result: Schema.Literals([
      "reserved",
      "approved",
      "executing",
      "verified",
      "failed",
      "cancelled",
    ]),
  },
}) {}

export function alreadyLive(state: typeof State.Type, plan: typeof Plan.Type) {
  return state.liveEvidence !== undefined && state.live === plan.release;
}

function reserve(
  state: typeof State.Type,
  command: Change,
  action: typeof Action.cases.Request.Type,
) {
  if (state._tag !== "idle") return Denied.make({ reason: "busy" });
  if (command.generation !== state.generation)
    return Denied.make({ reason: "stale" });
  if (!action.compatible) return Denied.make({ reason: "incompatible" });
  const { scope, operation, actor, plan } = command;
  const { proof } = action;
  if (state.staticScope) {
    if (scope !== state.staticScope) return Denied.make({ reason: "denied" });
    if (plan.kind !== "static" || !proof || !isDigest(plan.id))
      return Denied.make({ reason: "incompatible" });
    if (!promotionProof(plan, proof, state.generation))
      return Denied.make({ reason: "drift" });
    if (proof.verifier === actor) return Denied.make({ reason: "self" });
    if (alreadyLive(state, plan))
      return Denied.make({ reason: "already-current" });
  } else if (plan.kind === "static" || proof)
    return Denied.make({ reason: "denied" });
  return [
    Reserved.make({
      scope,
      operation,
      requester: actor,
      plan,
      ...(proof ? { verifier: proof.verifier } : {}),
    }),
  ];
}

export const isDigest = (reference: string) => /^[a-f0-9]{64}$/.test(reference);

function matchesProof(plan: typeof Plan.Type, proof: typeof StaticProof.Type) {
  return (
    plan.evidence === proof.id && plan.release === ReleaseId.make(proof.release)
  );
}

// Admission and historical inspection must bind the same immutable facts.
export function promotionProof(
  plan: typeof Plan.Type,
  proof: typeof StaticProof.Type,
  generation: typeof Generation.Type,
) {
  return (
    isDigest(plan.id) &&
    matchesProof(plan, proof) &&
    proof.promotionId === plan.id &&
    proof.generation === generation
  );
}

export function rollbackProof(
  plan: typeof Plan.Type,
  proof: typeof StaticProof.Type,
  generation: typeof Generation.Type,
) {
  return matchesProof(plan, proof) && proof.generation < generation;
}

// After a failed cutover, live still names the last verified site. Only a
// successful cutover moves that site into the one-step recovery slot.
export function rollbackPlan(state: typeof State.Type) {
  const { live, liveEvidence, previous } = state;
  if (state._tag !== "idle" || !state.staticScope || !live || !liveEvidence)
    return;
  const target = state.failed
    ? { release: live, evidence: liveEvidence }
    : previous;
  if (!target || (!state.failed && target.release === live)) return;
  return {
    ...target,
    kind: "static",
    id: PlanId.make(target.evidence),
  } satisfies typeof Plan.Type;
}

function rollback(
  state: typeof State.Type,
  command: Change,
  action: typeof Action.cases.Rollback.Type,
) {
  if (state._tag !== "idle") return Denied.make({ reason: "busy" });
  if (command.generation !== state.generation)
    return Denied.make({ reason: "stale" });
  if (command.scope !== state.staticScope)
    return Denied.make({ reason: "denied" });
  const { generation } = state;
  const retained = rollbackPlan(state);
  if (!retained) return Denied.make({ reason: "no-target" });
  const { plan, scope, operation, actor } = command;
  if (
    !samePlan(plan, retained) ||
    !rollbackProof(plan, action.proof, generation)
  )
    return Denied.make({ reason: "drift" });
  if (!action.artifactVerified) return Denied.make({ reason: "incompatible" });
  if (generation === Number.MAX_SAFE_INTEGER)
    return Denied.make({ reason: "exhausted" });
  return [
    RecoveryStarted.make({
      generation: Generation.make(generation + 1),
      scope,
      operation,
      plan,
      executor: actor,
      verifier: action.proof.verifier,
    }),
  ];
}

function start(
  executor: typeof Principal.Type,
  generation: typeof Generation.Type,
  action: typeof Action.cases.Start.Type,
) {
  if (!action.requesterGranted || !action.approverGranted) {
    return Denied.make({ reason: "denied" });
  }
  if (!action.compatible) return Denied.make({ reason: "incompatible" });
  if (generation === Number.MAX_SAFE_INTEGER)
    return Denied.make({ reason: "exhausted" });
  return [
    Executing.make({ executor, generation: Generation.make(generation + 1) }),
  ];
}

function pointer({
  staticScope,
  generation,
  live,
  liveEvidence,
  previous,
  failed,
}: typeof State.Type) {
  return {
    generation,
    live,
    ...(staticScope ? { staticScope } : {}),
    ...(liveEvidence ? { liveEvidence } : {}),
    ...(previous ? { previous } : {}),
    ...(failed ? { failed } : {}),
  };
}

export type InFlight =
  | typeof State.cases.executing.Type
  | typeof State.cases.recovering.Type;

export function inFlight(state: typeof State.Type) {
  return state._tag === "executing" || state._tag === "recovering";
}

function settle(state: InFlight, healthy: boolean) {
  if (!healthy)
    return State.cases.idle.make({
      ...pointer(state),
      ...(state.staticScope ? { failed: true } : {}),
    });
  const { generation, live, liveEvidence, plan } = state;
  if (state.staticScope && plan.evidence) {
    return State.cases.idle.make({
      generation,
      staticScope: state.staticScope,
      live: plan.release,
      liveEvidence: plan.evidence,
      ...(state._tag === "executing" && live && liveEvidence
        ? { previous: Retained.make({ release: live, evidence: liveEvidence }) }
        : {}),
    });
  }
  return State.cases.idle.make({ generation, live: plan.release });
}

export class Environment extends Aggregate("Environment", {
  id: Scope,
  keyOf: (command) => command.scope,
  state: State,
  initial: State.cases.idle.make({
    generation: Generation.make(17),
    live: ReleaseId.make("r41"),
  }),
  commands: [Change],
  invariants: {
    independent: (state) =>
      (state._tag !== "approved" && state._tag !== "executing") ||
      state.requester !== state.approver,
  },
  transitions: {
    monotone: ({ before, after }) => after.generation >= before.generation,
    exclusive: ({ command, before }) =>
      (command.action._tag !== "Request" &&
        command.action._tag !== "Rollback") ||
      before._tag === "idle",
  },
  decide: {
    Change: (state, command) => {
      const { action, operation, generation, plan, actor } = command;
      if (!command.allowed) return Denied.make({ reason: "denied" });
      if (action._tag === "Request") return reserve(state, command, action);
      if (action._tag === "Rollback") return rollback(state, command, action);
      if (state._tag === "idle") return Denied.make({ reason: "phase" });
      if (
        (action._tag === "Cancel" && inFlight(state)) ||
        (action._tag === "Approve" && state._tag !== "reserved") ||
        (action._tag === "Start" && state._tag !== "approved") ||
        (action._tag === "Observe" && !inFlight(state))
      )
        return Denied.make({ reason: "phase" });
      if (
        command.scope !== state.scope ||
        operation !== state.operation ||
        generation !== state.generation ||
        (action._tag !== "Cancel" && !action.fresh)
      )
        return Denied.make({ reason: "stale" });
      if (!samePlan(plan, state.plan)) {
        return Denied.make({ reason: "drift" });
      }
      switch (action._tag) {
        case "Cancel":
          return [Cancelled.make({})];
        case "Approve":
          if (state._tag !== "reserved")
            return Denied.make({ reason: "phase" });
          if (actor === state.requester) return Denied.make({ reason: "self" });
          if (state.verifier && actor !== state.verifier)
            return Denied.make({ reason: "denied" });
          return [Approved.make({ approver: actor })];
        case "Start":
          return start(actor, state.generation, action);
        case "Observe":
          if (!inFlight(state)) return Denied.make({ reason: "phase" });
          if (
            actor === state.executor ||
            actor === state.verifier ||
            (state._tag === "executing" &&
              (actor === state.requester || actor === state.approver))
          )
            return Denied.make({ reason: "self" });
          return [Observed.make({ healthy: action.healthy })];
      }
    },
  },
  evolve: {
    Reserved: (state, event) =>
      State.cases.reserved.make({
        ...pointer(state),
        ...(event.verifier ? { verifier: event.verifier } : {}),
        scope: event.scope,
        operation: event.operation,
        requester: event.requester,
        plan: event.plan,
      }),
    Approved: (state, event) =>
      state._tag === "reserved"
        ? State.cases.approved.make({
            ...state,
            _tag: "approved",
            approver: event.approver,
          })
        : state,
    Executing: (state, event) =>
      state._tag === "approved"
        ? State.cases.executing.make({
            ...state,
            _tag: "executing",
            generation: event.generation,
            executor: event.executor,
          })
        : state,
    Observed: (state, event) =>
      inFlight(state) ? settle(state, event.healthy) : state,
    Cancelled: (state) => State.cases.idle.make(pointer(state)),
    RecoveryStarted: (state, event) =>
      State.cases.recovering.make({
        ...pointer(state),
        scope: event.scope,
        operation: event.operation,
        plan: event.plan,
        executor: event.executor,
        verifier: event.verifier,
        generation: event.generation,
      }),
  },
  reply: {
    Change: (state, events) => {
      if (state._tag === "recovering") return { result: "executing" };
      if (state._tag !== "idle") return { result: state._tag };
      const event = events[0];
      if (event?._tag === "Cancelled") return { result: "cancelled" };
      return {
        result:
          event?._tag === "Observed" && event.healthy ? "verified" : "failed",
      };
    },
  },
}) {}

export class Releases extends Model("Releases", {
  aggregates: [Environment],
}) {}
