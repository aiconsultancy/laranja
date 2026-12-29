import { join } from "node:path";

import { Array, Context, Effect, Option, Schema } from "effect";

import {
  PlanError,
  RepositoryPath,
  Revision,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import { sha, withBuildLock } from "./build.ts";
import { Release } from "./diagnostic-contract.ts";
import { ServiceId } from "./environment-scope.ts";
import { ManagedExecution } from "./managed-results.ts";
import { ReviewSubject } from "./review-floor.ts";
import { isLinuxCli, loadPair, SelfManifest } from "./self-build.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const hash = (domain: "inputs" | "check" | "history", bytes: string) =>
  sha("laranja/integrated/" + domain + "/v1\0" + bytes);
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
  Effect.map(encodeInputs(inputs), (bytes) =>
    inputsDigest.make(hash("inputs", bytes)),
  );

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
  return Check.fields.receipt.make(
    hash("check", [job, inputs, result].join("\0")),
  );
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
  Effect.map(encodeHistory(history), (bytes) =>
    historyDigest.make(hash("history", bytes)),
  );

const reviews = digest.pipe(Schema.brand("IntegratedReviewsDigest"));
const VerifiedReviews = Schema.Struct({ subject: ReviewSubject, reviews });
const VerifiedBuild = Schema.Struct({
  subject: ReviewSubject,
  pair: SelfManifest,
});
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
    // Resolve from independently authenticated builder records for this
    // subject and its trusted recipe. Never attest a cache hit as a build.
    readonly verifiedBuild: (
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

function validChecks(
  checks: typeof Merge.Type.checks,
  expected: typeof inputsDigest.Type,
) {
  const jobs = new Set<typeof Job.Type>();
  for (const check of checks) {
    if (
      jobs.has(check.job) ||
      check.receipt !== integratedCheckDigest(check) ||
      check.inputs !== expected
    )
      return false;
    jobs.add(check.job);
  }
  return true;
}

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
  // The incident spans one fix-forward episode from a verified green
  // baseline. Even a later pass cannot erase its first recorded failure.
  let finalizedThroughOpening = true;
  let firstFailure:
    | {
        readonly subject: typeof ReviewSubject.Type;
        readonly check: typeof Check.Type;
      }
    | undefined;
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
    if (!validChecks(checks, expected)) return yield* refused();
    // A pending check here could later precede the proposed opening.
    if (!firstFailure && checks.length !== Job.literals.length)
      finalizedThroughOpening = false;
    for (const check of checks) {
      const { job, result } = check;
      if (result === "passed") open.delete(job);
      if (result === "failed") {
        firstFailure ??= { subject: inputs.subject, check };
        open.set(job, open.get(job) ?? parent);
      }
    }
  }
  return {
    firstFailure,
    finalizedThroughOpening,
    finalized: history.every(
      ({ checks }) => checks.length === Job.literals.length,
    ),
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

const readMain = Effect.gen(function* () {
  const host = yield* IntegratedMain;
  const pin = Option.getOrUndefined(pinOf(host.current()));
  if (!pin) return yield* refused();
  const history = yield* Schema.decodeUnknownEffect(MainHistory)(
    yield* host.history,
    strict,
  );
  const current = () =>
    Option.exists(pinOf(host.current()), (latest) => samePin(pin, latest));
  return { host, pin, current, ...(yield* replay(pin, history)) };
});

const decide = Effect.fnUntraced(function* ({
  host,
  pin,
  current,
  unresolved,
  incomplete,
  checks,
}: Effect.Success<typeof readMain>) {
  const { pair, subject } = pin.inputs;
  if (pair) {
    const built = yield* Schema.decodeUnknownEffect(VerifiedBuild)(
      yield* host.verifiedBuild(subject),
      strict,
    );
    if (!sameSubject(subject, built.subject) || !samePair(pair, built.pair))
      return yield* refused();
  }
  // A pass on the final revision closes any earlier failure of that job.
  // Keep the first unresolved revision for diagnosis.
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
    "existing",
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
});

export const inspectIntegratedMain = readMain.pipe(
  Effect.flatMap(decide),
  Effect.mapError(refused),
  Effect.catchDefect(() => Effect.fail(refused())),
);

export const MainFailure = Schema.Struct({
  source: SourceAlias,
  serviceId: ServiceId,
  production: Release,
  owner: Principal,
  receipt: Check.fields.receipt,
  selectedBy: Schema.NonEmptyArray(
    RepositoryPath.check(Schema.isMaxLength(512)),
  ).check(
    Schema.isMaxLength(64),
    Schema.makeFilter((paths) => new Set(paths).size === paths.length),
  ),
});
const VerifiedIncident = Schema.Struct({
  opening: MainFailure,
  correction: Schema.NullOr(
    Schema.Struct({
      serviceId: ServiceId,
      receipt: Check.fields.receipt,
      history: historyDigest,
      reviews,
    }),
  ),
});
const openingOf = Schema.decodeUnknownOption(MainFailure, strict);
const sameFailure = Schema.toEquivalence(MainFailure);

// Read the operator pin (including the current healthy production target)
// independently of the retained incident evidence. Both share the main
// authority fence and epoch. No candidate can supply either record.
export class MainIncident extends Context.Service<
  MainIncident,
  {
    readonly current: () => unknown;
    readonly verified: (
      serviceId: typeof ServiceId.Type,
      receipt: typeof Check.Type.receipt,
    ) => Effect.Effect<unknown, PlanError>;
  }
>()("laranja/hosts/MainIncident") {}

function matchesCorrection(
  correction: NonNullable<typeof VerifiedIncident.Type.correction>,
  opening: typeof MainFailure.Type,
  pin: typeof MainPin.Type,
) {
  return (
    correction.serviceId === opening.serviceId &&
    correction.receipt === opening.receipt &&
    correction.history === pin.history &&
    correction.reviews === pin.reviews
  );
}

export const inspectMainIncident = Effect.gen(function* () {
  const host = yield* MainIncident;
  const pin = Option.getOrUndefined(openingOf(host.current()));
  if (!pin) return yield* refused();
  const state = yield* readMain;
  const { firstFailure, current, incomplete } = state;
  if (
    !state.finalizedThroughOpening ||
    !firstFailure ||
    pin.receipt !== firstFailure.check.receipt ||
    !sameSource(pin.source, firstFailure.subject.candidate.source)
  )
    return yield* refused();
  const { opening, correction } = yield* Schema.decodeUnknownEffect(
    VerifiedIncident,
  )(yield* host.verified(pin.serviceId, pin.receipt), strict);
  if (
    !sameFailure(opening, pin) ||
    (correction && !matchesCorrection(correction, opening, state.pin))
  )
    return yield* refused();
  const unchanged = () =>
    Option.exists(openingOf(host.current()), (latest) =>
      sameFailure(pin, latest),
    ) && current();
  if (!unchanged()) return yield* refused();
  const { changeId, version, candidateId, generation, revision } =
    firstFailure.subject.candidate;
  const incident = {
    advisory: true as const,
    opening,
    affected: { changeId, version, candidateId, generation, revision },
    failure: firstFailure.check,
  };
  // Passing a different job or even an unrelated fully green integration
  // cannot establish that the reviewed change addressed this failure.
  if (!correction)
    return {
      ...incident,
      status: "open" as const,
      requiredBase: state.pin.inputs.subject.candidate.revision,
      incomplete,
      ifStale: "update-branch-and-review" as const,
      retry: {
        job: firstFailure.check.job,
        reason: "verify-fix-on-new-reviewed-inputs" as const,
      },
    };
  // No pending job can be left behind when the operator advances the
  // baseline. An open incident remains readable during stamp outages.
  if (!state.finalized) return yield* refused();
  const decision = yield* decide(state);
  if (decision.status !== "stamped" || !unchanged()) return yield* refused();
  return { ...incident, status: "corrected" as const, stamp: decision };
}).pipe(
  Effect.mapError(refused),
  Effect.catchDefect(() => Effect.fail(refused())),
);
