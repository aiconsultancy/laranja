import { join } from "node:path";

import { Array, Context, Effect, Option, Schema } from "effect";

import { PlanError, Revision, SourceAlias } from "../preview-plan/index.ts";
import { sha, withBuildLock } from "./build.ts";
import { ManagedExecution } from "./managed-results.ts";
import { ReviewSubject } from "./review-floor.ts";
import { isLinuxCli, loadPair, SelfManifest } from "./self-build.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const epoch = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("MainEvidenceEpoch"));

// This rehearsal retests the exact integrated tree and the standard pair.
// The managed execution describes the trusted suite, including its runner,
// recipe and trust scope. The build fingerprint covers the dependency inputs.
export const IntegratedInputs = Schema.Struct({
  subject: ReviewSubject,
  execution: ManagedExecution,
  plan: digest.pipe(Schema.brand("IntegratedPlanDigest")),
  pair: Schema.NullOr(SelfManifest),
}).check(
  Schema.makeFilter(
    ({ subject: { candidate }, pair }) =>
      candidate.source?.ref === "refs/heads/main" &&
      candidate.root === "." &&
      (!pair || pair.head === candidate.revision),
  ),
);
const inputsDigest = digest.pipe(Schema.brand("IntegratedInputsDigest"));
const encodeInputs = Schema.encodeEffect(
  Schema.fromJsonString(IntegratedInputs),
);
export const integratedInputsDigest = (inputs: typeof IntegratedInputs.Type) =>
  Effect.map(encodeInputs(inputs), (bytes) => inputsDigest.make(sha(bytes)));

// Fixed rehearsal policy. An optional job or a review cannot satisfy a check.
const Job = Schema.Literals(["quality", "release-model"]);
const Check = Schema.Struct({
  job: Job,
  inputs: inputsDigest,
  result: Schema.Literals(["passed", "failed", "skipped"]),
  receipt: digest.pipe(Schema.brand("IntegratedCheckDigest")),
});
// This identifies an authenticated outcome. The digest alone grants no
// provenance. Job IDs and results are fixed literals and contain no NUL.
export function integratedCheckDigest({
  job,
  inputs,
  result,
}: Omit<typeof Check.Type, "receipt">) {
  return Check.fields.receipt.make(sha([job, inputs, result].join("\0")));
}
const Merge = Schema.Struct({
  inputs: IntegratedInputs,
  checks: Schema.Array(Check).check(Schema.isMaxLength(Job.literals.length)),
});
export const MainHistory = Schema.NonEmptyArray(Merge).check(
  Schema.isMaxLength(128),
);
const historyDigest = digest.pipe(Schema.brand("MainHistoryDigest"));
const encodeHistory = Schema.encodeEffect(Schema.fromJsonString(MainHistory));
export const mainHistoryDigest = (history: typeof MainHistory.Type) =>
  Effect.map(encodeHistory(history), (bytes) => historyDigest.make(sha(bytes)));

const reviews = digest.pipe(Schema.brand("IntegratedReviewsDigest"));
const VerifiedReviews = Schema.Struct({ subject: ReviewSubject, reviews });
export const MainPin = Schema.Struct({
  epoch,
  baseline: Revision,
  inputs: IntegratedInputs,
  history: historyDigest,
  reviews: Schema.NullOr(reviews),
});

// The independent operator authenticates all sources and advances the epoch
// on every ref, grant, policy or evidence change, including reversals. These
// services are unavailable to candidate code and accept no caller receipts.
export class IntegratedMain extends Context.Service<
  IntegratedMain,
  {
    readonly current: () => unknown;
    readonly history: Effect.Effect<unknown, PlanError>;
    readonly verifiedReviews: (
      subject: typeof ReviewSubject.Type,
    ) => Effect.Effect<unknown, PlanError>;
    readonly directory: string;
  }
>()("laranja/hosts/IntegratedMain") {}

const strict = { onExcessProperty: "error" } as const;
const pinOf = Schema.decodeUnknownOption(MainPin, strict);
const samePin = Schema.toEquivalence(MainPin);
const sameSubject = Schema.toEquivalence(ReviewSubject);
const sameInputs = Schema.toEquivalence(IntegratedInputs);
const sameSource = Schema.toEquivalence(Schema.NullOr(SourceAlias));
const samePair = Schema.toEquivalence(SelfManifest);
const refused = () => PlanError.make({ phase: "evidence" });

const replay = Effect.fnUntraced(function* (
  pin: typeof MainPin.Type,
  history: typeof MainHistory.Type,
) {
  const { source } = pin.inputs.subject.candidate;
  const last = Array.lastNonEmpty(history);
  if (
    !sameInputs(last.inputs, pin.inputs) ||
    (yield* mainHistoryDigest(history)) !== pin.history
  )
    return yield* refused();
  let parent = pin.baseline;
  const seen = new Set([parent]);
  const open = new Map<typeof Job.Type, typeof Revision.Type>();
  for (const { inputs, checks } of history) {
    const { candidate } = inputs.subject;
    if (
      !sameSource(source, candidate.source) ||
      candidate.base !== parent ||
      seen.has(candidate.revision)
    )
      return yield* refused();
    parent = candidate.revision;
    seen.add(parent);
    const expected = yield* integratedInputsDigest(inputs);
    const jobs = new Set<typeof Job.Type>();
    for (const check of checks) {
      const { job, receipt, result } = check;
      if (
        jobs.has(job) ||
        receipt !== integratedCheckDigest(check) ||
        check.inputs !== expected
      )
        return yield* refused();
      jobs.add(job);
      if (result === "passed") open.delete(job);
      if (result === "failed") open.set(job, open.get(job) ?? parent);
    }
  }
  return {
    checks: last.checks,
    unresolved: Array.fromIterable(open).map(([job, since]) => ({
      job,
      since,
    })),
    incomplete: Job.literals.filter(
      (job) => !last.checks.some((c) => c.job === job && c.result === "passed"),
    ),
  };
});

export const inspectIntegratedMain = Effect.gen(function* () {
  const host = yield* IntegratedMain;
  const pin = Option.getOrUndefined(pinOf(host.current()));
  if (!pin) return yield* refused();
  const history = yield* Schema.decodeUnknownEffect(MainHistory)(
    yield* host.history,
    strict,
  );
  const { checks, unresolved, incomplete } = yield* replay(pin, history);
  const { pair, subject } = pin.inputs;
  const current = () =>
    Option.exists(pinOf(host.current()), (latest) => samePin(pin, latest));
  if (incomplete.length || unresolved.length || !pair || !pin.reviews) {
    if (!current()) return yield* refused();
    return {
      status: "held" as const,
      revision: subject.candidate.revision,
      unresolved,
      incomplete,
      missingPair: !pair,
      missingReviews: !pin.reviews,
    };
  }
  const verified = yield* Schema.decodeUnknownEffect(VerifiedReviews)(
    yield* host.verifiedReviews(subject),
    strict,
  );
  if (
    !sameSubject(subject, verified.subject) ||
    verified.reviews !== pin.reviews
  )
    return yield* refused();
  const saved = yield* withBuildLock(
    host.directory,
    join(host.directory, pair.fingerprint + ".json"),
    loadPair(host.directory, pair.head, pair.fingerprint),
  );
  if (
    !samePair(pair, saved.manifest) ||
    !isLinuxCli(saved.cli, pair.arch) ||
    !current()
  )
    return yield* refused();
  return {
    status: "stamped" as const,
    advisory: true as const,
    ...pin,
    reviews: verified.reviews,
    inputs: { ...pin.inputs, pair },
    checks,
  };
}).pipe(
  Effect.mapError(refused),
  Effect.catchDefect(() => Effect.fail(refused())),
);
