import { Schema } from "effect";

export const Revision = Schema.String.check(
  Schema.isPattern(/^(?:[a-f0-9]{40}|[a-f0-9]{64})$/),
);
const Candidate = Schema.Struct({
  root: Schema.String,
  kind: Schema.Literals(["static", "worker", "package"]),
  action: Schema.Literals(["preview", "unchanged", "review"]),
  reason: Schema.NullOr(Schema.String),
});
export type Candidate = typeof Candidate.Type;
export const Plan = Schema.Struct({
  advisory: Schema.Literal(true),
  head: Revision,
  base: Schema.NullOr(Revision),
  unmatched: Schema.Int,
  services: Schema.Array(Candidate),
});
export type Plan = typeof Plan.Type;
