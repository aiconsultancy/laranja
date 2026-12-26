import { Schema } from "effect";

const slug = Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/));
const timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("OutcomeTimestamp"));
const percent = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 10_000 }),
).pipe(Schema.brand("PercentBasisPoints"));

export const OutcomeGoal = Schema.Struct({
  metric: Schema.Struct({
    id: slug.pipe(Schema.brand("OutcomeMetricId")),
    unit: Schema.Literal("percent"),
    source: slug.pipe(Schema.brand("OutcomeSourceId")),
    window: Schema.Struct({ start: timestamp, end: timestamp }).check(
      Schema.makeFilter(({ start, end }) => start < end),
    ),
  }),
  baselineBasisPoints: percent,
  targetBasisPoints: percent,
}).check(
  Schema.makeFilter(
    ({ baselineBasisPoints, targetBasisPoints }) =>
      targetBasisPoints >= baselineBasisPoints,
  ),
);
