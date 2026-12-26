import { expect, test } from "bun:test";

import { type Brand, DateTime, Effect, Schema } from "effect";

import { Proposal } from "../src/preview-plan/index.ts";
import {
  OutcomeAssessment,
  OutcomeContext,
  OutcomeObservation,
  RecordedOutcomeAcceptance,
  assessOutcome,
} from "../src/release/index.ts";

const start = 1_798_156_800_000;
const end = start + 14 * 24 * 60 * 60 * 1_000;
const now = DateTime.makeUnsafe(end + 1_000);
const proposal = Schema.decodeSync(Proposal)({
  changeId: "C-24",
  version: 3,
  owner: "Jack",
  intent: "Reduce abandonment after an interruption",
  outcome: "Raise completion from 50% to 57.5%",
  constraints: ["Keep drafts private to their owner"],
  examples: ["Close after step two and resume at step three on another device"],
  evidence: ["Onboarding funnel completion within 48 hours"],
});
const pin = {
  scope: { organizationId: "team", projectId: "onboarding" },
  environmentId: "production",
  changeId: proposal.changeId,
  version: proposal.version,
  proposalDigest: "a".repeat(64),
  revision: "b".repeat(40),
  release: "c".repeat(64),
  generation: 18,
};
const metric: typeof OutcomeObservation.Encoded.metric = {
  id: "completion-within-48-hours",
  unit: "percent",
  source: "onboarding-funnel",
  window: { start, end },
};
const context = Schema.decodeSync(OutcomeContext)({
  pin,
  metric,
  owner: proposal.owner,
  baselineBasisPoints: 5_000,
  targetBasisPoints: 5_750,
});
const observation: typeof OutcomeObservation.Encoded = {
  pin,
  metric,
  owner: proposal.owner,
  observedAt: end,
  valueBasisPoints: 5_200,
};
const acceptance = {
  actor: "user:jack",
  reason: "Keep the work and investigate completion separately",
  decidedAt: end + 1,
};
const recorded = Schema.decodeSync(RecordedOutcomeAcceptance)({
  context,
  observation,
  acceptance,
});

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Pin = typeof OutcomeObservation.Type.pin;
type Metric = typeof OutcomeObservation.Type.metric;
export type OutcomeEvidenceContract = [
  Has<"OrganizationId", Pin["scope"]["organizationId"]>,
  Has<"ProjectId", Pin["scope"]["projectId"]>,
  Has<"OutcomeEnvironmentId", Pin["environmentId"]>,
  Has<"ChangeId", Pin["changeId"]>,
  Has<"ProposalVersion", Pin["version"]>,
  Has<"ProposalDigest", Pin["proposalDigest"]>,
  Has<"Revision", Pin["revision"]>,
  Has<"ArtifactDigest", Pin["release"]>,
  Has<"ReleaseGeneration", Pin["generation"]>,
  Has<"ProposalOwner", typeof OutcomeObservation.Type.owner>,
  Has<"OutcomeMetricId", Metric["id"]>,
  Has<"OutcomeSourceId", Metric["source"]>,
  Has<"OutcomeTimestamp", typeof OutcomeObservation.Type.observedAt>,
  Has<
    "PercentBasisPoints",
    NonNullable<typeof OutcomeObservation.Type.valueBasisPoints>
  >,
  Has<"PrincipalId", typeof RecordedOutcomeAcceptance.Type.acceptance.actor>,
];

const evaluate = (input: unknown, asOf = now) =>
  Effect.runPromise(assessOutcome(context, input, asOf));
const resultOf = (input: unknown) =>
  Effect.runPromise(assessOutcome(context, input, now).pipe(Effect.result));

test("reports the C-24 shortfall with exact percentage and relative changes", async () => {
  const observationJson = Schema.fromJsonString(OutcomeObservation);
  const decoded = Schema.decodeSync(OutcomeObservation)(observation);
  const bytesIn = Schema.encodeSync(observationJson)(decoded);
  const result = await evaluate(Schema.decodeSync(observationJson)(bytesIn));
  expect(result).toEqual({
    status: "missed",
    context,
    observation: decoded,
    percentagePointChange: 2,
    relativePercent: { numerator: 4, denominator: 1 },
    acceptance: null,
  });
  const assessmentJson = Schema.fromJsonString(OutcomeAssessment);
  const bytes = Schema.encodeSync(assessmentJson)(result);
  expect(Schema.decodeSync(assessmentJson)(bytes)).toEqual(result);
});

test.each([5_750, 5_751])(
  "meets C-24's target at %i basis points",
  async (value) => {
    const result = await evaluate({ ...observation, valueBasisPoints: value });
    expect(result.status).toBe("met");
  },
);

test("preserves exact fractional relative change and the zero-baseline distinction", async () => {
  const fractional = OutcomeContext.make({
    ...context,
    baselineBasisPoints: context.targetBasisPoints,
  });
  const result = await Effect.runPromise(
    assessOutcome(fractional, { ...observation, valueBasisPoints: 5_751 }, now),
  );
  expect(result).toMatchObject({
    status: "met",
    percentagePointChange: 0.01,
    relativePercent: { numerator: 2, denominator: 115 },
  });
  const zeroBaseline = Schema.decodeSync(OutcomeContext)({
    ...context,
    baselineBasisPoints: 0,
  });
  const zero = await Effect.runPromise(
    assessOutcome(
      zeroBaseline,
      { ...observation, valueBasisPoints: 5_750 },
      now,
    ),
  );
  expect(zero).toMatchObject({
    status: "met",
    percentagePointChange: 57.5,
    relativePercent: null,
  });
});

test("keeps interim evidence pending and missing evidence unknown", async () => {
  const interim = {
    ...observation,
    observedAt: end - 1,
    valueBasisPoints: 6_000,
  };
  expect((await evaluate(interim, DateTime.makeUnsafe(end - 1))).status).toBe(
    "pending",
  );
  expect((await evaluate(interim)).status).toBe("pending");
  expect((await evaluate(null, DateTime.makeUnsafe(end - 1))).status).toBe(
    "pending",
  );
  expect((await evaluate(null)).status).toBe("unknown");
  expect(
    (await evaluate({ ...observation, valueBasisPoints: null })).status,
  ).toBe("unknown");
});

test.each([
  { scope: { ...pin.scope, organizationId: "foreign" } },
  { scope: { ...pin.scope, projectId: "foreign" } },
  { environmentId: "staging" },
  { changeId: "C-25" },
  { version: 2 },
  { proposalDigest: "d".repeat(64) },
  { revision: "d".repeat(40) },
  { release: "d".repeat(64) },
  { generation: 17 },
])("rejects foreign or stale release pin %j", async (change) => {
  expect(
    await resultOf({ ...observation, pin: { ...pin, ...change } }),
  ).toMatchObject({
    _tag: "Failure",
    failure: { _tag: "OutcomeEvidenceError", reason: "mismatch" },
  });
});

test.each([
  { id: "started-onboarding" },
  { source: "another-funnel" },
  { window: { start: start + 1, end } },
])("rejects a mismatched measurement definition %j", async (change) => {
  expect(
    await resultOf({ ...observation, metric: { ...metric, ...change } }),
  ).toMatchObject({
    _tag: "Failure",
    failure: { reason: "mismatch" },
  });
});

test("rejects wrong owners, times outside the timeline, invalid units and malformed evidence", async () => {
  expect(
    await resultOf({ ...observation, owner: "Another owner" }),
  ).toMatchObject({
    _tag: "Failure",
    failure: { reason: "mismatch" },
  });
  for (const observedAt of [start - 1, now.epochMilliseconds + 1]) {
    expect(await resultOf({ ...observation, observedAt })).toMatchObject({
      _tag: "Failure",
      failure: { reason: "stale" },
    });
  }
  for (const input of [
    { ...observation, pin: { ...pin, revision: "main" } },
    { ...observation, pin: { ...pin, generation: 0 } },
    { ...observation, pin: { ...pin, environmentId: "../../../production" } },
    { ...observation, metric: { ...metric, unit: "seconds" } },
    { ...observation, metric: { ...metric, window: { start, end: start } } },
    { ...observation, metric: { ...metric, source: "raw logs" } },
    { ...observation, observedAt: "yesterday" },
    { ...observation, valueBasisPoints: 10_001 },
    { ...observation, valueBasisPoints: 5_750.1 },
    { ...observation, acceptance: { actor: "user:jack" } },
    { ...observation, rawLog: "untrusted input must not appear in the error" },
  ]) {
    expect(await resultOf(input)).toMatchObject({
      _tag: "Failure",
      failure: { reason: "invalid" },
    });
  }
  const rejected = await resultOf({ ...observation, surprise: "do-not-echo" });
  expect(JSON.stringify(rejected)).not.toContain("do-not-echo");
});

test("retains a recorded acceptance with the miss and original observation after rollback", async () => {
  const result = await Effect.runPromise(
    assessOutcome(context, observation, now, recorded),
  );
  expect(result).toMatchObject({ status: "missed", observation, acceptance });

  const afterRollback = Schema.decodeSync(OutcomeContext)({
    ...context,
    pin: { ...pin, generation: 19, release: "d".repeat(64) },
  });
  const rejected = await Effect.runPromise(
    assessOutcome(afterRollback, observation, now, recorded).pipe(
      Effect.result,
    ),
  );
  expect(rejected).toMatchObject({
    _tag: "Failure",
    failure: { reason: "mismatch" },
  });
  expect(
    await Effect.runPromise(
      assessOutcome(
        context,
        observation,
        DateTime.makeUnsafe(end + 86_400_000),
        recorded,
      ),
    ),
  ).toEqual(result);
});

test("binds a recorded decision to the exact observation and a completed miss", async () => {
  const attempts = [
    assessOutcome(
      context,
      { ...observation, valueBasisPoints: 5_201 },
      now,
      recorded,
    ),
    assessOutcome(context, null, now, recorded),
    assessOutcome(context, observation, DateTime.makeUnsafe(end), recorded),
  ];
  for (const attempt of attempts) {
    expect(await Effect.runPromise(attempt.pipe(Effect.result))).toMatchObject({
      _tag: "Failure",
      failure: { reason: "decision-mismatch" },
    });
  }
  const met = { ...observation, valueBasisPoints: 5_750 };
  const invalid = RecordedOutcomeAcceptance.make({
    ...recorded,
    observation: Schema.decodeSync(OutcomeObservation)(met),
  });
  expect(
    await Effect.runPromise(
      assessOutcome(context, met, now, invalid).pipe(Effect.result),
    ),
  ).toMatchObject({
    _tag: "Failure",
    failure: { reason: "decision-mismatch" },
  });
});

test.each([{ baselineBasisPoints: 4_900 }, { targetBasisPoints: 5_800 }])(
  "rejects a recorded decision for a changed goal %j",
  async (goal) => {
    const changed = Schema.decodeSync(OutcomeContext)({ ...context, ...goal });
    expect(
      await Effect.runPromise(assessOutcome(changed, observation, now)),
    ).toMatchObject({ status: "missed", acceptance: null });
    expect(
      await Effect.runPromise(
        assessOutcome(changed, observation, now, recorded).pipe(Effect.result),
      ),
    ).toMatchObject({
      _tag: "Failure",
      failure: { reason: "decision-mismatch" },
    });
  },
);
