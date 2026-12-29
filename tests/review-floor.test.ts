import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import { reviewFloor, ReviewSubject } from "../src/hosts/review-floor.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { pin } from "./inputs-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"ReviewDiffDigest", typeof ReviewSubject.Type.diff>,
  Has<"ReviewPolicyDigest", typeof ReviewSubject.Type.policy>,
];
const subject = {
  candidate: pin,
  diff: "d".repeat(64),
  policy: "e".repeat(64),
};
const base = {
  subject,
  trust: "public-contribution",
  minimum: "low",
  mode: "disabled",
  impacts: ["behaviour"],
};
function exercise(
  initial: unknown,
  reply: unknown = { tier: "critical" },
  current = initial,
) {
  let reads = 0;
  const requests: unknown[] = [];
  const result = reviewFloor({
    current: Effect.sync(() => (++reads === 1 ? initial : current)),
    suggest: (facts) => {
      requests.push(facts);
      return reply === null
        ? Effect.fail(PlanError.make({ phase: "grant" }))
        : Effect.succeed(reply);
    },
  }).pipe(Effect.result, Effect.runSync);
  return {
    requests,
    result:
      result._tag === "Success"
        ? { _tag: result._tag, success: result.success }
        : { _tag: result._tag },
  };
}
test("a complete scoped subject round trips without equating policy and diff", () => {
  const parsed = Schema.decodeSync(ReviewSubject)(subject);
  expect(Schema.encodeSync(ReviewSubject)(parsed)).toEqual(subject);
});
test("rules and operator minima survive disabled models without a single call", () => {
  for (const [impacts, minimum, expected] of [
    [["wording"], "trivial", "trivial"],
    [["presentation"], "trivial", "low"],
    [["behaviour"], "trivial", "medium"],
    [["contract", "wording"], "low", "high"],
    [["security"], "low", "critical"],
    [["wording"], "critical", "critical"],
    [["checks"], "trivial", "critical"],
    [["evidence-producer"], "medium", "critical"],
    [["unknown"], "low", "critical"],
  ] as const) {
    const { requests, result } = exercise({
      ...base,
      trust: "trusted",
      impacts,
      minimum,
    });
    expect(requests).toEqual([]);
    expect<unknown>(result).toEqual({
      _tag: "Success",
      success: {
        subject,
        mode: "disabled",
        floor: expected,
        required: expected,
        suggestion: null,
      },
    });
  }
});
test("public changes to checks or evidence and ambiguous inputs stop before advice", () => {
  for (const change of [
    { impacts: ["wording", "checks"] },
    { impacts: ["evidence-producer"] },
    { impacts: ["review-policy"] },
    { impacts: ["unknown"] },
    { impacts: [] },
    { impacts: ["wording", "wording"] },
    { currentPolicy: "trivial" },
    { subject: { ...subject, diff: "bad" } },
    { subject: { ...subject, policy: "bad" } },
    ...[
      { source: null },
      { base: pin.revision },
      {
        source: { ...pin.source, scope: { ...pin.scope, projectId: "other" } },
      },
    ].map((fields) => ({
      subject: { ...subject, candidate: { ...pin, ...fields } },
    })),
  ]) {
    const { requests, result } = exercise({
      ...base,
      mode: "escalate",
      ...change,
    });
    expect(requests).toEqual([]);
    expect(result._tag).toBe("Failure");
  }
});
test("only escalation can raise the required tier and no suggestion can lower it", () => {
  for (const [mode, tier, required] of [
    ["advisory", "critical", "medium"],
    ["escalate", "critical", "critical"],
    ["escalate", "trivial", "medium"],
    ["advisory", "low", "medium"],
  ]) {
    const { requests, result } = exercise({ ...base, mode }, { tier });
    expect(requests).toEqual([["behaviour"]]);
    expect<unknown>(result).toEqual({
      _tag: "Success",
      success: { subject, mode, floor: "medium", required, suggestion: tier },
    });
  }
});
test("model failures and unsolicited permissions never become verdicts", () => {
  for (const reply of [
    null,
    { tier: "low", approve: true },
    { tier: "admin" },
  ]) {
    expect(exercise({ ...base, mode: "escalate" }, reply).result._tag).toBe(
      "Failure",
    );
    expect<unknown>(
      exercise({ ...base, mode: "advisory" }, reply).result,
    ).toEqual({
      _tag: "Success",
      success: {
        subject,
        mode: "advisory",
        floor: "medium",
        required: "medium",
        suggestion: null,
      },
    });
  }
});
test("discard a response across changed authority, policy, diff or candidate", () => {
  const first = { ...base, mode: "escalate" };
  for (const change of [
    { mode: "disabled" },
    { trust: "trusted" },
    { minimum: "critical" },
    { impacts: ["checks"] },
    { subject: { ...subject, policy: "f".repeat(64) } },
    { subject: { ...subject, diff: "f".repeat(64) } },
    {
      subject: { ...subject, candidate: { ...pin, revision: "f".repeat(40) } },
    },
    { subject: null },
  ])
    expect(
      exercise(first, { tier: "low" }, { ...first, ...change }).result._tag,
    ).toBe("Failure");
});

test("revoked and malformed reads expose only the verification phase", () => {
  for (const mode of ["advisory", "escalate"]) {
    for (const interrupted of [1, 2]) {
      for (const unavailable of [false, true]) {
        let reads = 0;
        let requests = 0;
        const result = reviewFloor({
          current: Effect.suspend(() => {
            if (++reads !== interrupted)
              return Effect.succeed({ ...base, mode });
            return unavailable
              ? Effect.fail(PlanError.make({ phase: "grant" }))
              : Effect.succeed({ ...base, mode, private: "never return this" });
          }),
          suggest: () => {
            requests++;
            return Effect.fail(PlanError.make({ phase: "cloud" }));
          },
        }).pipe(Effect.result, Effect.runSync);
        expect(result._tag).toBe("Failure");
        if (result._tag === "Failure")
          expect(Object.entries(result.failure)).toEqual(
            Object.entries(PlanError.make({ phase: "verify" })),
          );
        expect(requests).toBe(interrupted - 1);
      }
    }
  }
});
