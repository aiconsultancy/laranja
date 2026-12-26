import { type DateTime, Effect, Schema } from "effect";

import { ChangeScope, Proposal, Revision } from "../../preview-plan/index.ts";
import { Generation, Principal, Receipt } from "../schemas.ts";

const slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/));
const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("OutcomeTimestamp"));
const percent = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 10_000 }),
).pipe(Schema.brand("PercentBasisPoints"));

const OutcomeReleasePin = Schema.Struct({
  scope: ChangeScope,
  environmentId: slug.pipe(Schema.brand("OutcomeEnvironmentId")),
  changeId: Proposal.fields.changeId,
  version: Proposal.fields.version,
  proposalDigest: Receipt.fields.proposalDigest,
  revision: Revision,
  release: Receipt.fields.artifactDigest,
  generation: Generation.check(Schema.isGreaterThan(0)),
});
const OutcomeMetric = Schema.Struct({
  id: slug.pipe(Schema.brand("OutcomeMetricId")),
  unit: Schema.Literal("percent"),
  source: slug.pipe(Schema.brand("OutcomeSourceId")),
  window: Schema.Struct({ start: timestamp, end: timestamp }).check(
    Schema.makeFilter(({ start, end }) => start < end),
  ),
});
const outcomeScope = {
  pin: OutcomeReleasePin,
  metric: OutcomeMetric,
  owner: Proposal.fields.owner.check(Schema.isMaxLength(128)),
};
export const OutcomeContext = Schema.Struct({
  ...outcomeScope,
  baselineBasisPoints: percent,
  targetBasisPoints: percent,
});
export const OutcomeObservation = Schema.Struct({
  ...outcomeScope,
  observedAt: timestamp,
  valueBasisPoints: Schema.NullOr(percent),
});
const Acceptance = Schema.Struct({
  actor: Principal,
  reason: Schema.NonEmptyString.check(
    Schema.isPattern(/\S/),
    Schema.isMaxLength(1_024),
  ),
  decidedAt: timestamp,
});
export const RecordedOutcomeAcceptance = Schema.Struct({
  context: OutcomeContext,
  observation: OutcomeObservation,
  acceptance: Acceptance,
});

const completed = {
  context: OutcomeContext,
  observation: OutcomeObservation,
  percentagePointChange: Schema.Finite.check(
    Schema.isBetween({ minimum: -100, maximum: 100 }),
  ),
  relativePercent: Schema.NullOr(
    Schema.Struct({
      numerator: Schema.Int,
      denominator: Schema.Int.check(Schema.isGreaterThan(0)),
    }),
  ),
};
export const OutcomeAssessment = Schema.Union([
  Schema.Struct({
    status: Schema.Literals(["pending", "unknown"]),
    context: OutcomeContext,
    observation: Schema.NullOr(OutcomeObservation),
  }),
  Schema.Struct({ status: Schema.Literal("met"), ...completed }),
  Schema.Struct({
    status: Schema.Literal("missed"),
    ...completed,
    acceptance: Schema.NullOr(Acceptance),
  }),
]);

export class OutcomeEvidenceError extends Schema.TaggedError<OutcomeEvidenceError>()(
  "OutcomeEvidenceError",
  {
    reason: Schema.Literals([
      "invalid",
      "mismatch",
      "stale",
      "decision-mismatch",
    ]),
  },
) {}
const sameRelease = Schema.toEquivalence(OutcomeReleasePin);
const sameMetric = Schema.toEquivalence(OutcomeMetric);
const sameContext = Schema.toEquivalence(OutcomeContext);
const sameObservation = Schema.toEquivalence(OutcomeObservation);
const decodeObservation = Schema.decodeUnknownEffect(
  Schema.NullOr(OutcomeObservation),
  { onExcessProperty: "error" },
);

function relativePercent(change: number, baseline: number) {
  if (baseline === 0) return null;
  const numerator = change * 100;
  let divisor = Math.abs(numerator);
  let remainder = baseline;
  while (remainder !== 0) {
    const next = divisor % remainder;
    divisor = remainder;
    remainder = next;
  }
  return { numerator: numerator / divisor, denominator: baseline / divisor };
}

function reportOutcome(
  context: typeof OutcomeContext.Type,
  observation: typeof OutcomeObservation.Type | null,
  now: DateTime.Utc,
): typeof OutcomeAssessment.Type {
  if (
    (observation?.observedAt ?? now.epochMilliseconds) <
    context.metric.window.end
  )
    return { status: "pending", context, observation };
  if (!observation || observation.valueBasisPoints === null)
    return { status: "unknown", context, observation };
  const change = observation.valueBasisPoints - context.baselineBasisPoints;
  const report = {
    context,
    observation,
    percentagePointChange: change / 100,
    relativePercent: relativePercent(change, context.baselineBasisPoints),
  };
  return observation.valueBasisPoints >= context.targetBasisPoints
    ? { status: "met", ...report }
    : { status: "missed", ...report, acceptance: null };
}

// Supply the adopted goal and exact release from the authorised read path.
// A recorded decision comes from an independently checked decision record.
export const assessOutcome = Effect.fn("outcome.assess")(function* (
  context: typeof OutcomeContext.Type,
  input: unknown,
  now: DateTime.Utc,
  recorded?: typeof RecordedOutcomeAcceptance.Type,
) {
  const observation = yield* decodeObservation(input).pipe(
    Effect.mapError(() => OutcomeEvidenceError.make({ reason: "invalid" })),
  );
  if (observation) {
    if (
      !sameRelease(context.pin, observation.pin) ||
      !sameMetric(context.metric, observation.metric) ||
      observation.owner !== context.owner
    )
      return yield* OutcomeEvidenceError.make({ reason: "mismatch" });
    if (
      observation.observedAt < context.metric.window.start ||
      observation.observedAt > now.epochMilliseconds
    )
      return yield* OutcomeEvidenceError.make({ reason: "stale" });
  }
  const report = reportOutcome(context, observation, now);
  if (!recorded) return report;
  if (
    report.status !== "missed" ||
    !sameContext(context, recorded.context) ||
    !sameObservation(report.observation, recorded.observation) ||
    recorded.acceptance.decidedAt < report.observation.observedAt ||
    recorded.acceptance.decidedAt > now.epochMilliseconds
  )
    return yield* OutcomeEvidenceError.make({ reason: "decision-mismatch" });
  return { ...report, acceptance: recorded.acceptance };
});
