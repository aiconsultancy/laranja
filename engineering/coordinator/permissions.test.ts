import { expect, test } from "bun:test";
import { strictEqual } from "node:assert";

import { type Brand, Effect, Schema, type SchemaAST } from "effect";

import { Principal } from "../../src/hosts/access.ts";
import { reconciliation } from "./authority.ts";
import { Target } from "./delivery.ts";
import { request } from "./fixture.ts";
import { Authority } from "./journal.ts";
import {
  compatibleGrants,
  Delegation,
  Expiry,
  grant,
  possibleGrant,
  Rules,
  type GrantFact,
} from "./permissions.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type PermissionContract = [
  Has<"TrialPolicyVersion", typeof Authority.Type.policyVersion>,
  Has<"TrialEnvironmentScope", typeof Rules.Type.scope>,
  Has<"TrialDelegationId", typeof Delegation.Type.id>,
  Has<"TrialOperationId", typeof Delegation.Type.operation>,
  Has<"TrialGeneration", typeof Delegation.Type.generation>,
  Has<"TrialPlanId", typeof Delegation.Type.plan.id>,
  Has<"TeamId", typeof Delegation.Type.team>,
  Has<"PrincipalId", typeof Delegation.Type.delegator>,
  Has<"PrincipalId", typeof Delegation.Type.agent>,
  Has<"PrincipalId", Parameters<typeof grant>[1]>,
  Has<"TrialPermissionExpiry", typeof Delegation.Type.expires>,
  Has<"TrialPermissionExpiry", (typeof Rules.Type.expiries)[number]["expires"]>,
];

const owner = Principal.make("user:owner");
const checker = Principal.make("user:check");
const agent = Principal.make("service:bot.access");
const runner = Principal.make("service:runner.access");
const observer = Principal.make("service:observer.access");
const target = {
  scope: request.scope,
  operation: request.operation,
  plan: request.plan,
  generation: request.generation,
};
const { scope, ...delegatedTarget } = target;
const delegation = {
  ...delegatedTarget,
  id: "delegation-a",
  agent,
  delegator: owner,
  team: "builders",
  expires: 200,
} satisfies typeof Delegation.Encoded;
const policy = {
  issuer: "https://example.cloudflareaccess.com",
  audience: "a".repeat(64),
  runner,
  verifiers: [checker, agent, owner],
  grants: [
    { team: "ops", preview: "Viewer", production: "Admin" },
    { team: "builders", preview: "Developer", production: null },
    { team: "reviewers", preview: "Viewer", production: null },
  ],
  members: [
    { principal: owner, team: "ops" },
    { principal: owner, team: "builders" },
    { principal: agent, team: "builders" },
    { principal: checker, team: "reviewers" },
  ],
} satisfies typeof Rules.Encoded.policy;
const configured = {
  scope,
  policy,
  observer,
  expiries: [owner, checker, agent, runner, observer].map((principal) => ({
    principal,
    expires: 300,
  })),
  revoked: [],
  delegations: [delegation],
} satisfies typeof Rules.Encoded;

const decodeTarget = Schema.decodeOption(Target);
const decodeRules = Schema.decodeOption(Rules);
const expectedDelegation = Schema.decodeOption(Delegation)(delegation);
strictEqual(expectedDelegation._tag, "Some");
const delegated = { principal: agent, delegation: expectedDelegation.value };

function decide(
  principal: typeof Principal.Type,
  action: Parameters<typeof grant>[2],
  rules: Partial<typeof Rules.Encoded> = {},
  attempted: typeof Target.Encoded = target,
  now = 100,
) {
  const parsed = decodeRules({ ...configured, ...rules });
  const destination = decodeTarget(attempted);
  strictEqual(parsed._tag, "Some");
  strictEqual(destination._tag, "Some");
  return grant(parsed.value, principal, action, destination.value, now);
}

test("permission rules round-trip through the wire schema and reject invalid domain values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const strict = {
        onExcessProperty: "error",
      } satisfies SchemaAST.ParseOptions;
      const json = Schema.fromJsonString(Rules);
      const wire = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(configured);
      const decoded = yield* Schema.decodeEffect(json)(wire, strict);
      expect(yield* Schema.encodeEffect(Rules)(decoded)).toEqual(configured);
      const encoded = yield* Schema.encodeEffect(json)(decoded);
      expect(yield* Schema.decodeEffect(json)(encoded, strict)).toEqual(
        decoded,
      );
      for (const invalid of [-1, 0, 0.1, Infinity, Number.MAX_SAFE_INTEGER])
        expect(Schema.is(Expiry)(invalid)).toBe(false);
      const accepts = Schema.decodeUnknownOption(Delegation);
      for (const invalid of [
        { id: "delegation/other" },
        { delegator: "owner" },
        { agent: "service:bot" },
        { team: "Other" },
        { operation: "promotion/18" },
        { generation: -1 },
        { plan: { id: "plan-a" } },
        { scope },
      ])
        expect(accepts({ ...delegation, ...invalid }, strict)._tag).toBe(
          "None",
        );
    }),
  ));

test("direct or one-hop Request grants preserve the acting principal and bind delegation to the exact target", () => {
  expect(decide(owner, "Request")).toEqual({ principal: owner });
  expect(decide(agent, "Request")).toEqual(delegated);
  expect(decide(agent, "Request", { delegations: [] })).toBeUndefined();
  for (const changes of [
    { scope: "example/other/staging" },
    { operation: "promotion-19" },
    { generation: target.generation + 1 },
    { plan: { ...target.plan, id: "plan-b" } },
    { plan: { ...target.plan, release: "r43" } },
    { plan: { ...target.plan, evidence: "a".repeat(64) } },
  ])
    expect(
      decide(agent, "Request", {}, { ...target, ...changes }),
    ).toBeUndefined();
  expect(
    decide(owner, "Request", {}, { ...target, scope: "example/other/staging" }),
  ).toBeUndefined();
  expect(
    decide(agent, "Request", {
      delegations: [{ ...delegation, delegator: runner }],
    }),
  ).toBeUndefined();
  expect(
    decide(agent, "Request", {
      delegations: [{ ...delegation, delegator: agent }],
    }),
  ).toBeUndefined();
  const peer = Principal.make("service:peer.access");
  const members = [
    ...policy.members,
    { principal: peer, team: "ops" },
    { principal: peer, team: "builders" },
  ];
  const expiries = [...configured.expiries, { principal: peer, expires: 300 }];
  expect(
    decide(agent, "Request", {
      policy: { ...policy, members },
      expiries,
      delegations: [{ ...delegation, delegator: peer }],
    }),
  ).toBeUndefined();
});

test("delegation requires shared membership and developer access on the named team", () => {
  for (const nonmember of [owner, agent]) {
    const members = policy.members.filter(
      ({ principal, team }) =>
        principal !== nonmember || team !== delegation.team,
    );
    expect(
      decide(agent, "Request", { policy: { ...policy, members } }),
    ).toBeUndefined();
  }
  expect(
    decide(agent, "Request", {
      delegations: [{ ...delegation, team: "reviewers" }],
    }),
  ).toBeUndefined();
  const restricted: typeof Rules.Encoded.policy = {
    ...policy,
    members: [...policy.members, { principal: agent, team: "outside" }],
    grants: [
      ...policy.grants.map<(typeof Rules.Encoded.policy.grants)[number]>(
        (row) =>
          row.team === delegation.team ? { ...row, preview: "Viewer" } : row,
      ),
      { team: "outside", preview: "Developer", production: null },
    ],
  };
  expect(decide(agent, "Request", { policy: restricted })).toBeUndefined();
  const split: typeof Rules.Encoded.policy = {
    ...policy,
    grants: policy.grants.map((row) =>
      row.team === "ops" ? { ...row, preview: null } : row,
    ),
  };
  expect(decide(owner, "Request", { policy: split })).toBeUndefined();
  expect(decide(agent, "Request", { policy: split })).toBeUndefined();
  expect(decide(owner, "Cancel", { policy: split })).toEqual({
    principal: owner,
  });
});

test("approval is direct, eligible and independent of both delegation participants", () => {
  expect(decide(checker, "Approve")).toEqual({ principal: checker });
  expect(decide(owner, "Approve")).toBeUndefined();
  expect(decide(agent, "Approve")).toBeUndefined();
  expect(
    decide(checker, "Approve", { policy: { ...policy, verifiers: [] } }),
  ).toBeUndefined();
  const members = [...policy.members, { principal: checker, team: "ops" }];
  expect(
    decide(checker, "Approve", { policy: { ...policy, members } }),
  ).toBeUndefined();
  const formerAdmin = policy.members.filter(({ team }) => team !== "ops");
  expect(
    decide(owner, "Approve", { policy: { ...policy, members: formerAdmin } }),
  ).toBeUndefined();
  expect(decide(agent, "Approve", { delegations: [] })).toEqual({
    principal: agent,
  });
});

test("start, delivery and observation require their own dedicated services and cancellation requires direct admin", () => {
  for (const action of ["Start", "Deliver", "Observe", "Cancel"] as const) {
    const allowed =
      action === "Observe" ? observer : action === "Cancel" ? owner : runner;
    for (const principal of [owner, checker, agent, runner, observer]) {
      expect(decide(principal, action)).toEqual(
        principal === allowed ? { principal } : undefined,
      );
    }
  }
  expect(decide(runner, "Start", { observer: runner })).toBeUndefined();
  expect(decide(runner, "Observe", { observer: runner })).toBeUndefined();
  expect(decide(checker, "Observe", { observer: checker })).toBeUndefined();
  expect(decide(checker, "Approve", { observer: checker })).toBeUndefined();
  const members = [...policy.members, { principal: runner, team: "builders" }];
  expect(
    decide(runner, "Deliver", { policy: { ...policy, members } }),
  ).toBeUndefined();
  expect(
    decide(runner, "Deliver", { policy: { ...policy, verifiers: [runner] } }),
  ).toBeUndefined();
});

test("missing, revoked, duplicate and expired participation fails closed", () => {
  expect(decide(agent, "Request", {}, target, 199)).toBeDefined();
  expect(decide(agent, "Request", {}, target, 200)).toBeUndefined();
  expect(decide(owner, "Request", {}, target, 299)).toBeDefined();
  expect(decide(owner, "Request", {}, target, 300)).toBeUndefined();
  for (const participant of [agent, owner]) {
    expect(
      decide(agent, "Request", { revoked: [participant] }),
    ).toBeUndefined();
    const otherExpiries = configured.expiries.filter(
      ({ principal }) => principal !== participant,
    );
    expect(
      decide(agent, "Request", { expiries: otherExpiries }),
    ).toBeUndefined();
    const expired = [
      ...otherExpiries,
      { principal: participant, expires: 100 },
    ];
    expect(decide(agent, "Request", { expiries: expired })).toBeUndefined();
    const conflicting = [...expired, { principal: participant, expires: 300 }];
    expect(decide(agent, "Request", { expiries: conflicting })).toBeUndefined();
  }
  expect(decide(checker, "Approve", { revoked: [checker] })).toBeUndefined();
  expect(decide(runner, "Deliver", { revoked: [runner] })).toBeUndefined();
  expect(decide(observer, "Observe", { revoked: [observer] })).toBeUndefined();
  for (const now of [-1, NaN, 0.1, Infinity])
    expect(decide(owner, "Cancel", {}, target, now)).toBeUndefined();
});

test("conflicting nominations and duplicate delegation IDs do not fall back to another grant", () => {
  for (const conflicting of [
    { ...delegation, id: "delegation-b" },
    { ...delegation, operation: "promotion-19" },
  ]) {
    const rules = { delegations: [delegation, conflicting] };
    expect(decide(agent, "Request", rules)).toBeUndefined();
    expect(decide(owner, "Request", rules)).toBeUndefined();
  }
  const members = [...policy.members, { principal: agent, team: "ops" }];
  const direct = { policy: { ...policy, members }, delegations: [] };
  expect(decide(agent, "Request", direct)).toEqual({ principal: agent });
  expect(
    decide(agent, "Request", { ...direct, delegations: [delegation] }),
  ).toEqual(delegated);
  expect(
    decide(agent, "Request", {
      ...direct,
      delegations: [{ ...delegation, expires: 100 }],
    }),
  ).toBeUndefined();
  expect(
    decide(
      agent,
      "Request",
      { ...direct, delegations: [delegation] },
      {
        ...target,
        plan: { ...target.plan, id: "plan-b" },
      },
    ),
  ).toBeUndefined();
});

test("journalled authority carries the exact policy version without tokens", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const valid = { policyVersion: "v1", expires: 201, delegation };
      const decoded = yield* Schema.decodeEffect(Authority)(valid);
      expect(yield* Schema.encodeEffect(Authority)(decoded)).toEqual(valid);
      expect(Schema.is(Authority)({ ...valid, policyVersion: "" })).toBe(false);
    }),
  ));

test("an operation nomination precludes direct handover and rollback across generations and policy replacement", () => {
  const original = decodeTarget(target);
  strictEqual(original._tag, "Some");
  const next = decodeTarget({ ...target, generation: target.generation + 1 });
  const rules = decodeRules(configured);
  strictEqual(next._tag, "Some");
  strictEqual(rules._tag, "Some");
  const interval = { from: 100, through: 110 };
  const delegated: GrantFact = {
    ...interval,
    required: {
      action: "Request",
      target: original.value,
      principal: agent,
      delegation: expectedDelegation.value,
    },
  };
  for (const action of ["Cancel", "Approve", "Rollback"] as const) {
    const required = {
      action,
      target: next.value,
      principal: agent,
      direct: action === "Rollback" ? undefined : "handover",
    } satisfies GrantFact["required"];
    const direct = { ...interval, required };
    expect(compatibleGrants([direct])).toBe(true);
    expect(compatibleGrants([direct, delegated])).toBe(false);
    expect(compatibleGrants([delegated, direct])).toBe(false);
    expect(possibleGrant(rules.value, required, 100, 110)).toBe(false);
  }
  const ordinary = {
    ...interval,
    required: { action: "Approve", principal: agent, target: next.value },
  } satisfies GrantFact;
  expect(possibleGrant(rules.value, ordinary.required, 100, 110)).toBe(true);
  expect(compatibleGrants([ordinary, delegated])).toBe(true);
});

test.each([
  {},
  { changeScope: { organizationId: "example", projectId: "unrelated" } },
])(
  "replay preserves the original human Reconcile grant under %j",
  (binding) => {
    const selected = decodeTarget(target);
    const rules = decodeRules({
      ...configured,
      policy: {
        ...policy,
        ...binding,
        members: [...policy.members, { principal: agent, team: "ops" }],
      },
      delegations: [],
    });
    strictEqual(selected._tag, "Some");
    strictEqual(rules._tag, "Some");
    for (const operator of [owner, agent]) {
      const receipt = {
        operator,
        target: selected.value,
        acknowledgedAt: 105,
        authority: { expires: 200, policyVersion: "v1" },
      };
      const use = reconciliation(
        { get: () => receipt },
        selected.value,
        100,
        110,
      )?.steps[0];
      const required = use?.grants[0];
      if (!use || !required) throw new Error("Missing reconciliation grant");
      expect(possibleGrant(rules.value, required, use.from, use.through)).toBe(
        operator === owner,
      );
    }
  },
);

test("a service application grant does not confer separate gateway authority", () => {
  const rules = {
    policy: {
      ...policy,
      members: [...policy.members, { principal: agent, team: "ops" }],
    },
    delegations: [],
  };
  expect(decide(agent, "Rollback", rules)).toBeUndefined();
  const production = { ...target, scope: "example/demo/production" };
  const scoped = {
    ...rules,
    scope: production.scope,
    policy: {
      ...rules.policy,
      changeScope: { organizationId: "example", projectId: "demo" },
    },
  };
  expect(decide(agent, "Rollback", scoped, production)).toEqual({
    principal: agent,
  });
  expect(decide(agent, "GatewayRecovery", scoped, production)).toBeUndefined();
  expect(decide(owner, "GatewayRecovery", rules)).toEqual({ principal: owner });
});
