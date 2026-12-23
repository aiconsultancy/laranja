import {
  Aggregate,
  Command,
  Event,
  Model,
  Rejection,
} from "@alchemy.run/domain";
import { Schema } from "effect";

import { EvidenceId, Principal } from "../../src/release/index.ts";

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

// Only a verified static pointer can supply a one-step rollback target.
const Retained = Schema.Struct({ release: ReleaseId, evidence: EvidenceId });
const current = {
  generation: Generation,
  live: Schema.NullOr(ReleaseId),
  liveEvidence: Schema.optionalKey(EvidenceId),
  previous: Schema.optionalKey(Retained),
};
const reservation = {
  scope: Scope,
  operation: OperationId,
  requester: Principal,
  plan: Plan,
};
const approved = { ...current, ...reservation, approver: Principal };
const State = Schema.TaggedUnion({
  idle: current,
  reserved: { ...current, ...reservation },
  approved,
  executing: { ...approved, executor: Principal },
});

const Action = Schema.TaggedUnion({
  Cancel: {},
  Rollback: { artifactVerified: Schema.Boolean, proofGeneration: Generation },
  Request: { compatible: Schema.Boolean },
  Approve: { fresh: Schema.Boolean },
  Start: {
    fresh: Schema.Boolean,
    compatible: Schema.Boolean,
    requesterGranted: Schema.Boolean,
    approverGranted: Schema.Boolean,
  },
  Observe: { fresh: Schema.Boolean, healthy: Schema.Boolean },
});

class Reserved extends Event("Reserved", reservation) {}
class Approved extends Event("Approved", { approver: Principal }) {}
class Executing extends Event("Executing", {
  generation: Generation,
  executor: Principal,
}) {}
class Cancelled extends Event("Cancelled", {}) {}
class RolledBack extends Event("RolledBack", {
  generation: Generation,
  target: Retained,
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
  events: [Reserved, Approved, Executing, Observed, Cancelled, RolledBack],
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

const requiredPhase = {
  Approve: "reserved",
  Start: "approved",
  Observe: "executing",
};

function reserve(
  state: typeof State.Type,
  command: Change,
  compatible: boolean,
) {
  if (state._tag !== "idle") return Denied.make({ reason: "busy" });
  if (command.generation !== state.generation)
    return Denied.make({ reason: "stale" });
  if (!compatible) return Denied.make({ reason: "incompatible" });
  const { scope, operation, actor, plan } = command;
  if (plan.kind === "static") {
    if (!plan.evidence || !isDigest(plan.release) || !isDigest(plan.id))
      return Denied.make({ reason: "incompatible" });
    if (state.liveEvidence && state.live === plan.release)
      return Denied.make({ reason: "already-current" });
  }
  return [Reserved.make({ scope, operation, requester: actor, plan })];
}

const isDigest = (reference: string) => /^[a-f0-9]{64}$/.test(reference);

function rollback(
  state: typeof State.Type,
  command: Change,
  action: typeof Action.cases.Rollback.Type,
) {
  if (state._tag !== "idle") return Denied.make({ reason: "busy" });
  if (command.generation !== state.generation)
    return Denied.make({ reason: "stale" });
  const { previous, liveEvidence, generation } = state;
  if (
    !previous ||
    !liveEvidence ||
    !state.live ||
    state.live === previous.release
  )
    return Denied.make({ reason: "no-target" });
  const { plan } = command;
  if (
    plan.kind !== "static" ||
    plan.release !== previous.release ||
    plan.evidence !== previous.evidence ||
    plan.id !== PlanId.make(previous.evidence) ||
    action.proofGeneration >= generation
  )
    return Denied.make({ reason: "drift" });
  if (!action.artifactVerified) return Denied.make({ reason: "incompatible" });
  if (generation === Number.MAX_SAFE_INTEGER)
    return Denied.make({ reason: "exhausted" });
  return [
    RolledBack.make({
      generation: Generation.make(generation + 1),
      target: previous,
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
  generation,
  live,
  liveEvidence,
  previous,
}: typeof State.Type) {
  return {
    generation,
    live,
    ...(liveEvidence ? { liveEvidence } : {}),
    ...(previous ? { previous } : {}),
  };
}

function settle(state: typeof State.cases.executing.Type, healthy: boolean) {
  if (!healthy) return State.cases.idle.make(pointer(state));
  const { generation, live, liveEvidence, plan } = state;
  if (plan.kind === "static" && plan.evidence) {
    return State.cases.idle.make({
      generation,
      live: plan.release,
      liveEvidence: plan.evidence,
      ...(live && liveEvidence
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
      command.action._tag !== "Request" || before._tag === "idle",
  },
  decide: {
    Change: (state, command) => {
      const { action, operation, generation, plan, actor } = command;
      if (!command.allowed) return Denied.make({ reason: "denied" });
      if (action._tag === "Request")
        return reserve(state, command, action.compatible);
      if (action._tag === "Rollback") return rollback(state, command, action);
      if (state._tag === "idle") return Denied.make({ reason: "phase" });
      const phaseMatches =
        action._tag === "Cancel"
          ? state._tag !== "executing"
          : state._tag === requiredPhase[action._tag];
      if (!phaseMatches) return Denied.make({ reason: "phase" });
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
          return actor === state.requester
            ? Denied.make({ reason: "self" })
            : [Approved.make({ approver: actor })];
        case "Start":
          return start(actor, state.generation, action);
        case "Observe":
          if (state._tag !== "executing")
            return Denied.make({ reason: "phase" });
          if (
            actor === state.requester ||
            actor === state.approver ||
            actor === state.executor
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
      state._tag === "executing" ? settle(state, event.healthy) : state,
    Cancelled: (state) => State.cases.idle.make(pointer(state)),
    RolledBack: (_, event) =>
      State.cases.idle.make({
        generation: event.generation,
        live: event.target.release,
        liveEvidence: event.target.evidence,
      }),
  },
  reply: {
    Change: (state, events) => {
      if (state._tag !== "idle") return { result: state._tag };
      const event = events[0];
      if (event?._tag === "Cancelled") return { result: "cancelled" };
      return {
        result:
          event?._tag === "RolledBack" ||
          (event?._tag === "Observed" && event.healthy)
            ? "verified"
            : "failed",
      };
    },
  },
}) {}

export class Releases extends Model("Releases", {
  aggregates: [Environment],
}) {}
