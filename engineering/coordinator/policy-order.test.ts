import { expect, test } from "bun:test";

import { Option, Schema } from "effect";

import { Principal } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Authority } from "./journal.ts";
import { Rules, type RequiredGrant } from "./permissions.ts";
import { orderedPolicies } from "./policy-order.ts";

const runner = "service:runner.access";
const owner = Principal.make("user:owner");
const rules = Option.getOrThrow(
  Schema.decodeOption(Rules)({
    scope: "example/app/production",
    policy: {
      issuer: "https://example.cloudflareaccess.com",
      audience: "a".repeat(64),
      runner,
      verifiers: ["user:check"],
      grants: [{ team: "ops", preview: "Viewer", production: "Admin" }],
      members: [{ principal: owner, team: "ops" }],
    },
    observer: "service:observer.access",
    expiries: [{ principal: owner, expires: 300 }],
    revoked: [],
    delegations: [],
  }),
);
const target = Option.getOrThrow(
  Schema.decodeOption(Target)({
    scope: "example/app/production",
    operation: "restore",
    generation: 2,
    plan: {
      kind: "static",
      id: "b".repeat(64),
      evidence: "b".repeat(64),
      release: "c".repeat(64),
    },
  }),
);
const rollback: RequiredGrant = {
  action: "Rollback",
  principal: owner,
  target,
};

const use = (
  policy: string,
  from: number,
  through = from,
  grants: readonly RequiredGrant[] = [],
) => ({
  policyVersion: Authority.fields.policyVersion.make(policy),
  from,
  through,
  grants,
});
type Use = ReturnType<typeof use>;
const span = (
  admission: readonly Use[],
  through: number,
  rest: {
    refresh?: Use;
    after?: readonly Use[];
    cancellations?: readonly Use[];
    dispatched?: boolean;
  } = {},
) => ({
  cancellations: [],
  refresh: undefined,
  dispatched: true,
  after: [],
  ...rest,
  admission,
  through,
});
const ordered = (windows: readonly ReturnType<typeof span>[], now: Use) =>
  orderedPolicies(
    { prefix: [], windows, suffix: [now] },
    { rules, authority: { policyVersion: now.policyVersion } },
  );
// The first release settles under v1 at 10. Each case continues from there.
const settled = span([use("v1", 0, 5)], 5, { after: [use("v1", 10)] });
const open = (
  admission: readonly Use[],
  refresh: Use,
  dispatched = false,
  through = 100,
) => span(admission, through, { refresh, dispatched });

test.each([
  ["an unchanged policy", [settled], use("v1", 50), true],
  ["one replacement", [settled], use("v2", 50), true],
  [
    "a replaced version that returns",
    [settled, span([use("v2", 0, 20)], 20, { after: [use("v2", 30)] })],
    use("v1", 50),
    false,
  ],
  [
    "a cancelled reservation between versions",
    [
      settled,
      span([], 100, { cancellations: [use("v2", 20, 30)], dispatched: false }),
    ],
    use("v3", 50),
    true,
  ],
  [
    "a cancelled reservation under a version that returns",
    [
      settled,
      span([], 100, { cancellations: [use("v2", 20, 30)], dispatched: false }),
    ],
    use("v1", 50),
    false,
  ],
  [
    "a refresh before a later cancellation under its own version",
    [
      settled,
      {
        ...open([], use("v1", 20, 25)),
        cancellations: [use("v1", 40, 45)],
      },
    ],
    use("v2", 50),
    true,
  ],
  [
    "a refresh before a later cancellation under another version",
    [
      settled,
      {
        ...open([], use("v3", 20, 25)),
        cancellations: [use("v2", 40, 45)],
      },
    ],
    use("v4", 50),
    true,
  ],
  [
    "a decision that expired before the previous observation",
    [settled, span([use("v2", 0, 9)], 100, { dispatched: false })],
    use("v2", 50),
    false,
  ],
] as const)("policy history with %s", (_, windows, now, valid) => {
  expect(ordered(windows, now)).toBe(valid);
});

test.each([
  ["before a replacement", [use("v2", 0, 100)], use("v1", 20, 25), true],
  [
    "after the reservation it follows",
    [use("v1", 0, 15)],
    use("v2", 20, 25),
    true,
  ],
  ["between two replacements", [use("v2", 0, 30)], use("v3", 20, 25), true],
  [
    "too late to precede the reservation",
    [use("v2", 0, 15)],
    use("v3", 20, 25),
    false,
  ],
  [
    "inside another version",
    [use("v1", 0, 30), use("v2", 0, 30)],
    use("v1", 40, 45),
    false,
  ],
] as const)(
  "an observer refresh %s fits only where its policy was current",
  (_, admission, refresh, valid) => {
    expect(ordered([settled, open(admission, refresh)], use("v2", 50))).toBe(
      valid,
    );
  },
);

test("a promotion rechecks its grants after a refresh while a rollback keeps its admission", () => {
  const refresh = use("v2", 20, 25);
  const admitted = (grants: readonly RequiredGrant[]) => [
    use("v2", 0, 15, grants),
  ];
  const now = use("v3", 50);
  expect(ordered([settled, open(admitted([]), refresh, true)], now)).toBe(
    false,
  );
  expect(
    ordered([settled, open(admitted([rollback]), refresh, true)], now),
  ).toBe(true);
  // The refresh still has to precede the acknowledged switch.
  expect(
    ordered([settled, open(admitted([rollback]), refresh, true, 19)], now),
  ).toBe(false);
});

test("the current policy must grant what its own decisions used", () => {
  const history = (from: number) => [
    settled,
    span([use("v2", from, 400, [rollback])], 400),
  ];
  expect(ordered(history(20), use("v2", 400))).toBe(true);
  expect(ordered(history(300), use("v2", 400))).toBe(false);
});
