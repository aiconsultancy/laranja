import { Effect, Option, Schema } from "effect";

import { CandidatePin, ChangeScope, PlanError } from "../preview-plan/index.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const levels = ["trivial", "low", "medium", "high", "critical"] as const;
const Tier = Schema.Literals(levels);
type Tier = typeof Tier.Type;
const Mode = Schema.Literals(["disabled", "advisory", "escalate"]);
const sameScope = Schema.toEquivalence(ChangeScope);

// The operator resolves this from the base, its complete diff and the
// trusted check dependency graph. A candidate supplies none of these facts.
export const ReviewSubject = Schema.Struct({
  candidate: CandidatePin,
  diff: digest.pipe(Schema.brand("ReviewDiffDigest")),
  policy: digest.pipe(Schema.brand("ReviewPolicyDigest")),
}).check(
  Schema.makeFilter(
    ({ candidate }) =>
      candidate.source !== null &&
      sameScope(candidate.scope, candidate.source.scope) &&
      candidate.base !== candidate.revision,
  ),
);
const impact = Schema.Literals([
  "wording",
  "presentation",
  "behaviour",
  "contract",
  "security",
  "checks",
  "review-policy",
  "evidence-producer",
  "unknown",
]);
const Snapshot = Schema.Struct({
  subject: ReviewSubject,
  trust: Schema.Literals(["public-contribution", "trusted"]),
  minimum: Tier,
  mode: Mode,
  impacts: Schema.Array(impact).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(9),
  ),
});
const strict = { onExcessProperty: "error" } as const;
const same = Schema.toEquivalence(Snapshot);
const invalid = () => PlanError.make({ phase: "verify" });
const rule = {
  wording: "trivial",
  presentation: "low",
  behaviour: "medium",
  contract: "high",
  security: "critical",
  checks: "critical",
  "review-policy": "critical",
  "evidence-producer": "critical",
  unknown: "critical",
} satisfies Record<typeof impact.Type, Tier>;
const higher = (a: Tier, b: Tier) =>
  levels.indexOf(a) >= levels.indexOf(b) ? a : b;
const Advice = Schema.Struct({ tier: Tier });
const advice = Schema.decodeUnknownOption(Advice, strict);

type ReviewHost = {
  readonly current: Effect.Effect<unknown, PlanError>;
  // A separately isolated adapter. Never send paths, candidate content,
  // repository identifiers, user identities or operator policy to a model.
  readonly suggest: (
    impacts: readonly (typeof impact.Type)[],
  ) => Effect.Effect<unknown, PlanError>;
};

const load = (host: ReviewHost) =>
  host.current.pipe(
    Effect.flatMap((raw) => Schema.decodeUnknownEffect(Snapshot)(raw, strict)),
    Effect.mapError(invalid),
  );

// A minimum for later review planning only. No verdict or approval here.
export const reviewFloor = Effect.fn("review.floor")(function* (
  host: ReviewHost,
) {
  const snapshot = yield* load(host);
  const { subject, trust, minimum, mode, impacts } = snapshot;
  const unique = new Set(impacts);
  if (
    unique.size !== impacts.length ||
    (trust === "public-contribution" &&
      (unique.has("checks") ||
        unique.has("review-policy") ||
        unique.has("evidence-producer") ||
        unique.has("unknown")))
  )
    return yield* invalid();
  const floor = impacts.reduce<Tier>(
    (prior, item) => higher(prior, rule[item]),
    minimum,
  );
  const assessment = { subject, mode, floor };
  if (mode === "disabled")
    return { ...assessment, required: floor, suggestion: null };
  const proposed = yield* host.suggest([...impacts]).pipe(
    Effect.map(advice),
    Effect.orElseSucceed(() => Option.none()),
  );
  if (!same(snapshot, yield* load(host))) return yield* invalid();
  if (Option.isNone(proposed)) {
    if (mode === "escalate") return yield* invalid();
    return { ...assessment, required: floor, suggestion: null };
  }
  const suggestion = proposed.value.tier;
  return {
    ...assessment,
    required: mode === "escalate" ? higher(floor, suggestion) : floor,
    suggestion,
  };
});
