import {
  Aggregate,
  Command,
  Event,
  Model,
  Rejection,
} from "@alchemy.run/domain";
import { Schema } from "effect";

const slug = "[a-z][a-z0-9-]{0,62}";
export const Scope = Schema.String.check(
  Schema.isPattern(new RegExp(`^${slug}/${slug}/${slug}$`)),
).pipe(Schema.brand("TrialEnvironmentScope"));
const identifier = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
);
export const OperationId = identifier.pipe(Schema.brand("TrialOperationId"));
export const PrincipalId = identifier.pipe(Schema.brand("TrialPrincipalId"));
export const CommandId = identifier.pipe(Schema.brand("TrialCommandId"));
export const ReleaseId = identifier.pipe(Schema.brand("TrialReleaseId"));
export const PlanId = identifier.pipe(Schema.brand("TrialPlanId"));
export const Generation = Schema.Natural.pipe(Schema.brand("TrialGeneration"));
export const Plan = Schema.Struct({ release: ReleaseId, id: PlanId });

const current = { generation: Generation, live: ReleaseId };
const reservation = {
  operation: OperationId,
  requester: PrincipalId,
  plan: Plan,
};
const approved = { ...current, ...reservation, approver: PrincipalId };
const State = Schema.TaggedUnion({
  idle: current,
  reserved: { ...current, ...reservation },
  approved,
  executing: approved,
});

const Action = Schema.TaggedUnion({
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
class Approved extends Event("Approved", { approver: PrincipalId }) {}
class Executing extends Event("Executing", { generation: Generation }) {}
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
  ]),
}) {}

export class Change extends Command("Change", {
  input: {
    scope: Scope,
    operation: OperationId,
    actor: PrincipalId,
    generation: Generation,
    plan: Plan,
    allowed: Schema.Boolean,
    action: Action,
  },
  events: [Reserved, Approved, Executing, Observed],
  rejects: [Denied],
  reply: {
    result: Schema.Literals([
      "reserved",
      "approved",
      "executing",
      "verified",
      "failed",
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
  const { operation, actor, plan } = command;
  return [Reserved.make({ operation, requester: actor, plan })];
}

function start(
  generation: typeof Generation.Type,
  action: typeof Action.cases.Start.Type,
) {
  if (!action.requesterGranted || !action.approverGranted) {
    return Denied.make({ reason: "denied" });
  }
  if (!action.compatible) return Denied.make({ reason: "incompatible" });
  if (generation === Number.MAX_SAFE_INTEGER)
    return Denied.make({ reason: "exhausted" });
  return [Executing.make({ generation: Generation.make(generation + 1) })];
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
      if (state._tag === "idle" || state._tag !== requiredPhase[action._tag]) {
        return Denied.make({ reason: "phase" });
      }
      if (
        operation !== state.operation ||
        generation !== state.generation ||
        !action.fresh
      ) {
        return Denied.make({ reason: "stale" });
      }
      if (plan.id !== state.plan.id || plan.release !== state.plan.release) {
        return Denied.make({ reason: "drift" });
      }
      switch (action._tag) {
        case "Approve":
          return actor === state.requester
            ? Denied.make({ reason: "self" })
            : [Approved.make({ approver: actor })];
        case "Start":
          return start(state.generation, action);
        case "Observe":
          return [Observed.make({ healthy: action.healthy })];
      }
    },
  },
  evolve: {
    Reserved: (state, event) =>
      State.cases.reserved.make({
        generation: state.generation,
        live: state.live,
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
          })
        : state,
    Observed: (state, event) =>
      state._tag === "executing"
        ? State.cases.idle.make({
            generation: state.generation,
            live: event.healthy ? state.plan.release : state.live,
          })
        : state,
  },
  reply: {
    Change: (state, events) => ({
      result:
        state._tag === "idle"
          ? events[0]?._tag === "Observed" && events[0].healthy
            ? "verified"
            : "failed"
          : state._tag,
    }),
  },
}) {}

export class Releases extends Model("Releases", {
  aggregates: [Environment],
}) {}
