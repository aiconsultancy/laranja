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
    action === "Rollback" ||
    (action === "Deliver" && isRollback(target.plan))
  ) {
    const project = policy.changeScope;
    if (
      project &&
      target.scope !==
        [project.organizationId, project.projectId, "production"].join("/")
    )
      return;
    return principal.startsWith("user:") &&
      !isRunner &&
      !isObserver &&
      grants.some(admin)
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
