import { Schema } from "effect";

import { Policy, Principal } from "../../src/hosts/access.ts";
import { Target } from "./delivery.ts";
import { isRollback } from "./environment.ts";

const milliseconds = Schema.Natural.check(
  Schema.isLessThanOrEqualTo(8_640_000_000_000_000),
);
export const Expiry = milliseconds
  .check(Schema.isGreaterThan(0))
  .pipe(Schema.brand("TrialPermissionExpiry"));
const DelegationId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
).pipe(Schema.brand("TrialDelegationId"));
const { scope, ...targetFields } = Target.fields;
const { team } = Policy.fields.members.value.fields;

export const Delegation = Schema.Struct({
  id: DelegationId,
  delegator: Principal,
  agent: Principal,
  team,
  ...targetFields,
  expires: Expiry,
});

export const Rules = Schema.Struct({
  scope,
  policy: Policy,
  observer: Principal,
  expiries: Schema.Array(
    Schema.Struct({ principal: Principal, expires: Expiry }),
  ),
  revoked: Schema.Array(Principal),
  delegations: Schema.Array(Delegation),
  rollbackRecovery: Schema.optionalKey(
    Schema.Struct({ target: Target, successor: Principal, expires: Expiry }),
  ),
});

type Action =
  | "Request"
  | "GatewayRecovery"
  | "Rollback"
  | "Approve"
  | "Start"
  | "Deliver"
  | "Observe"
  | "Cancel";
type Grant = {
  readonly principal: typeof Principal.Type;
  readonly delegation?: typeof Delegation.Type;
};
type TeamGrant = (typeof Policy.Type.grants)[number];

const validTime = Schema.is(milliseconds);
const samePlan = Schema.toEquivalence(targetFields.plan);

export function active(
  rules: typeof Rules.Type,
  principal: typeof Principal.Type,
  now: number,
) {
  const [expiry, duplicate] = rules.expiries.filter(
    (row) => row.principal === principal,
  );
  return (
    expiry !== undefined &&
    !duplicate &&
    expiry.expires > now &&
    !rules.revoked.includes(principal)
  );
}

function grantsFor(
  policy: typeof Policy.Type,
  principal: typeof Principal.Type,
) {
  return policy.grants.filter((grant) =>
    policy.members.some(
      (member) => member.principal === principal && member.team === grant.team,
    ),
  );
}

const admin = (grant: TeamGrant) => grant.production === "Admin";
const promote = (grant: TeamGrant) => admin(grant) && grant.preview !== null;

function matchesProject(
  policy: typeof Policy.Type,
  target: typeof Target.Type,
) {
  const project = policy.changeScope;
  return (
    !project ||
    target.scope ===
      [project.organizationId, project.projectId, "production"].join("/")
  );
}

// A nomination reserves the agent for the operation and precludes
// direct authority even when the target generation changes.
function directRole(
  rules: typeof Rules.Type,
  principal: typeof Principal.Type,
  target: typeof Target.Type,
) {
  return (
    matchesProject(rules.policy, target) &&
    !rules.delegations.some(
      (row) => row.agent === principal && row.operation === target.operation,
    )
  );
}

// Recovery and platform updates act on production directly. Authorise the
// caller first. This checks the project and nomination, not Admin, expiry or
// revocation. A service needs an explicit production project. Existing human
// installations can predate project bindings.
export function directOperator(
  rules: typeof Rules.Type,
  principal: typeof Principal.Type,
  target: typeof Target.Type,
) {
  return (
    (principal.startsWith("user:") || rules.policy.changeScope !== undefined) &&
    directRole(rules, principal, target)
  );
}

// The target uses the reservation's base generation. The host resolves the
// caller and rechecks the grants for previously journalled participants.
export function grant(
  rules: typeof Rules.Type,
  principal: typeof Principal.Type,
  action: Action,
  target: typeof Target.Type,
  now: number,
): Grant | undefined {
  if (
    target.scope !== rules.scope ||
    !validTime(now) ||
    !active(rules, principal, now)
  )
    return;
  // An operation has one nomination, and a delegation ID identifies one
  // nomination in the scoped policy.
  const [nomination, conflict] = rules.delegations.filter(
    (row) => row.operation === target.operation,
  );
  if (
    conflict ||
    (nomination &&
      rules.delegations.some(
        (row) => row.id === nomination.id && row !== nomination,
      ))
  )
    return;
  const delegation =
    nomination &&
    nomination.generation === target.generation &&
    samePlan(nomination.plan, target.plan)
      ? nomination
      : undefined;
  const { policy, observer } = rules;
  const grants = grantsFor(policy, principal);
  const isRunner = principal === policy.runner;
  const isObserver = principal === observer;
  const verifier = policy.verifiers?.includes(principal);
  const involved =
    delegation &&
    (delegation.agent === principal || delegation.delegator === principal);
  const result = { principal };

  if (
    action === "GatewayRecovery" ||
    action === "Rollback" ||
    (action === "Deliver" && isRollback(target.plan))
  ) {
    if (isRunner || isObserver || !grants.some(admin)) return;
    // Keep the original human Rollback and gateway checks for existing journals.
    if (principal.startsWith("user:"))
      return matchesProject(policy, target) ? result : undefined;
    return action !== "GatewayRecovery" &&
      directOperator(rules, principal, target)
      ? result
      : undefined;
  }
  if (action === "Start" || action === "Deliver" || action === "Observe") {
    if (
      !principal.startsWith("service:") ||
      grants.length > 0 ||
      verifier ||
      involved
    )
      return;
    const assigned =
      action === "Observe" ? isObserver && !isRunner : isRunner && !isObserver;
    return assigned ? result : undefined;
  }
  if (isRunner || isObserver) return;
  if (action === "Approve") {
    return verifier &&
      !involved &&
      grants.some((grant) => grant.preview !== null) &&
      !grants.some(admin)
      ? result
      : undefined;
  }
  if (action === "Cancel") return grants.some(admin) ? result : undefined;
  if (action !== "Request") return;
  // Treat the nominated agent as a delegate for this operation. An invalid
  // nomination cannot convert a delegated request into a direct one.
  if (nomination?.agent !== principal)
    return grants.some(promote) ? result : undefined;
  if (!delegation) return;

  const { delegator } = delegation;
  const delegateGrant = grants.find((grant) => grant.team === delegation.team);
  if (
    !principal.startsWith("service:") ||
    !delegator.startsWith("user:") ||
    delegator === policy.runner ||
    delegator === observer ||
    !active(rules, delegator, now) ||
    delegation.expires <= now ||
    (delegateGrant?.preview !== "Developer" &&
      delegateGrant?.preview !== "Admin")
  )
    return;

  // Both parties must belong to the named team. The human must also hold a
  // complete promotion grant in a single team.
  const delegatorGrants = grantsFor(policy, delegator);
  return delegatorGrants.some((grant) => grant.team === delegation.team) &&
    delegatorGrants.some(promote)
    ? { principal, delegation }
    : undefined;
}

// Facts required by retained decisions. A rollback proof identifies a
// historical verifier, not an approver under the rollback policy.
type Actor = typeof Principal.Type;
export type RequiredGrant = {
  readonly direct?: "recovery" | undefined;
  readonly principal: Actor;
  readonly target: typeof Target.Type;
} & (
  | { action: "Request"; delegation: typeof Delegation.Type | undefined }
  | {
      action: "Rollback";
      replacing?: { actor: Actor; reserved: typeof Target.Type };
    }
  | { action: "Approve" | "Start" | "Observe" | "Cancel" | "GatewayRecovery" }
);
const sameTarget = Schema.toEquivalence(Target);
const sameDelegation = Schema.toEquivalence(Schema.UndefinedOr(Delegation));

// Only an identical rules version can corroborate an actual grant.
// Expiries are checked at the earliest feasible use, never at read time.
export function possibleGrant(
  rules: typeof Rules.Type,
  required: RequiredGrant,
  from: number,
  through: number,
) {
  const { principal, target, action } = required;
  if (
    required.direct === "recovery" &&
    !directOperator(rules, principal, target)
  )
    return false;
  let at = from;
  if (action === "Rollback" && required.replacing) {
    const { actor, reserved } = required.replacing;
    const nomination = rules.rollbackRecovery;
    if (
      !nomination ||
      nomination.successor !== principal ||
      !sameTarget(nomination.target, target)
    )
      return false;
    // A prior executor can become ineligible under unchanged rules by
    // expiring. A later retry by the same successor needs a fresh grant.
    if (grant(rules, actor, "Cancel", reserved, at)) {
      const row = rules.expiries.find((entry) => entry.principal === actor);
      if (!row || row.expires > through) return false;
      at = row.expires;
    }
    if (at >= nomination.expires) return false;
  }
  const allowed = grant(rules, principal, action, target, at);
  return (
    !!allowed &&
    sameDelegation(
      allowed.delegation,
      action === "Request" ? required.delegation : undefined,
    )
  );
}

export type GrantFact = {
  readonly required: RequiredGrant;
  readonly from: number;
  readonly through: number;
};

// Replaced rules are unavailable. Compare only the fixed assignments
// and expiry ordering implied by decisions under one version.
export function compatibleGrants(facts: readonly GrantFact[]) {
  const members = new Set<Actor>();
  const admins = new Map<Actor, number>();
  const verifiers = new Set<Actor>();
  const nominations = new Map<
    typeof DelegationId.Type,
    typeof Delegation.Type
  >();
  let runner: Actor | undefined;
  let observer: Actor | undefined;
  let takeover:
    | { target: typeof Target.Type; original: Actor; through: number }
    | undefined;
  for (const { required, from, through } of facts) {
    const { principal } = required;
    if (required.action === "Start") {
      if (runner && runner !== principal) return false;
      runner = principal;
      continue;
    }
    if (required.action === "Observe") {
      if (observer && observer !== principal) return false;
      observer = principal;
      continue;
    }
    members.add(principal);
    if (required.action === "Approve") {
      verifiers.add(principal);
      continue;
    }
    let admin = principal;
    if (required.action === "Request" && required.delegation) {
      const { delegation } = required;
      const prior = nominations.get(delegation.id);
      if (prior && !sameDelegation(prior, delegation)) return false;
      nominations.set(delegation.id, delegation);
      admin = delegation.delegator;
      members.add(admin);
    }
    admins.set(admin, Math.max(admins.get(admin) ?? 0, from));
    if (required.action === "Rollback" && required.replacing) {
      if (takeover && !sameTarget(takeover.target, required.target))
        return false;
      takeover ??= {
        target: required.target,
        original: required.replacing.actor,
        through,
      };
    }
  }
  // An older policy may be gone, but its delegated requests still prove
  // which agents could not also act directly on that operation.
  for (const nomination of nominations.values()) {
    if (
      facts.some(
        ({ required }) =>
          (required.direct ||
            (required.action === "Rollback" &&
              required.principal.startsWith("service:"))) &&
          required.principal === nomination.agent &&
          required.target.operation === nomination.operation,
      )
    )
      return false;
  }
  // ResumeRollback requires the original Admin to be ineligible. A grant
  // cannot become active again until the rules change.
  if (takeover && (admins.get(takeover.original) ?? -1) >= takeover.through)
    return false;
  return (
    (!runner || (runner !== observer && !members.has(runner))) &&
    (!observer || !members.has(observer)) &&
    ![...verifiers].some((actor) => admins.has(actor))
  );
}
