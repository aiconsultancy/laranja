import { Clock, Effect, Schema } from "effect";

import { CandidatePin, ChangeScope } from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import { Policy } from "./access.ts";
import { account } from "./platform-receipts.ts";
import { Origin } from "./release-origin.ts";

const id = Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/));
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const at = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000_000_000_000, maximum: 9_999_999_999_999 }),
).pipe(Schema.brand("RevocationTrialTime"));
const { changeId, candidateId, generation } = CandidatePin.fields;
const previewId = id.pipe(Schema.brand("WorkerPreviewId"));
const backend = id.pipe(Schema.brand("PreviewBackendId"));
const subject = Schema.String.check(
  Schema.isPattern(
    /^worker:[a-zA-Z0-9_-]{1,128}:preview:[a-zA-Z0-9_-]{1,128}$/,
  ),
).pipe(Schema.brand("WorkerPreviewSubject"));
const Stack = Schema.Struct({
  candidateId,
  generation,
  previewId,
  origin: Origin,
  backend,
  dataDigest: digest.pipe(Schema.brand("PreviewDataDigest")),
});
const Route = Schema.Struct({
  origin: Origin,
  generation,
  kind: Schema.Literals(["preview", "deployment", "alternate"]),
});
const client = Schema.Struct({
  issuer: Policy.fields.issuer,
  principal: Principal.check(Schema.isPattern(/^user:/)),
});
const context = Schema.Struct({
  run: digest.pipe(Schema.brand("RevocationTrialId")),
  scope: ChangeScope,
  changeId,
  account,
  worker: id.pipe(Schema.brand("PreviewWorkerId")),
  issuer: Schema.String.check(
    Schema.makeFilter((url) => Schema.is(Origin)(url)),
  ).pipe(Schema.brand("PreviewTokenIssuer")),
  audience: Schema.NonEmptyString.check(
    Schema.isPattern(/^[a-zA-Z0-9:/._-]{1,256}$/),
  ).pipe(Schema.brand("PreviewApiAudience")),
  client,
  control: Principal.check(Schema.isPattern(/^service:/)),
});

// The operator supplies a fresh run ID and the complete registration history
// independently of the observer. The report cannot choose which origins count.
export const RevocationTrial = Schema.Struct({
  context,
  retired: Stack,
  sibling: Stack,
  routes: Schema.NonEmptyArray(Route),
}).check(
  Schema.makeFilter(
    ({ retired, sibling }) =>
      retired.candidateId !== sibling.candidateId &&
      retired.previewId !== sibling.previewId &&
      retired.backend !== sibling.backend &&
      retired.dataDigest !== sibling.dataDigest,
  ),
  Schema.makeFilter(({ retired, sibling, routes }) => {
    const origins = new Set(routes.map((route) => route.origin));
    const deployments = routes.filter((route) => route.kind === "deployment");
    const previews = routes.filter((route) => route.kind === "preview");
    return (
      origins.size === routes.length &&
      !origins.has(sibling.origin) &&
      routes.every((route) => route.generation <= retired.generation) &&
      previews.length === 1 &&
      previews[0]?.origin === retired.origin &&
      previews[0].generation === retired.generation &&
      deployments.some((route) => route.generation === retired.generation) &&
      deployments.some((route) => route.generation < retired.generation) &&
      routes.some((route) => route.kind === "alternate")
    );
  }),
);

const allowed = Schema.Struct({
  read: Schema.Literal(200),
  write: Schema.Literal(200),
});
const forbidden = Schema.Struct({
  read: Schema.Literal(403),
  write: Schema.Literal(403),
});
const serving = Schema.Struct({ stack: Stack, status: Schema.Literal(200) });
const denial = Schema.Struct({
  at,
  healthy: Schema.Literal(200),
  control: allowed,
  originalSubject: forbidden,
  decision: Schema.Literal("grant-revoked"),
  routes: Schema.NonEmptyArray(
    Schema.Struct({
      route: Route,
      anonymous: forbidden,
      formerClient: forbidden,
    }),
  ),
});

// One independently verified trace. The same still-valid assertion and client
// session cover the baseline and all denial rounds. Never submit credentials.
export const RevocationTrace = Schema.Struct({
  context,
  original: Schema.Struct({
    previewId,
    subject,
    backend,
    issuedAt: at,
    expiresAt: at,
  }),
  sessionExpiresAt: at,
  before: Schema.Struct({
    at,
    retired: serving,
    sibling: serving,
    originalSubject: allowed,
  }),
  revocation: Schema.Struct({ at, backend, subject }),
  beforeRemoval: denial,
  removal: Schema.Struct({ at, previewId }),
  afterRemoval: denial,
  absence: Schema.Struct({
    at,
    previewId,
    independentlyAbsent: Schema.Literal(true),
  }),
  replacement: Schema.Struct({ at, origin: Origin, previewId, subject }),
  afterReplacement: denial,
  surviving: Schema.Struct({ at, ...serving.fields }),
});

export class RevocationError extends Schema.TaggedError<RevocationError>()(
  "RevocationError",
  {
    reason: Schema.Literals([
      "registration",
      "evidence",
      "identity",
      "timing",
      "coverage",
      "sibling",
    ]),
  },
) {}
const refuse = (reason: RevocationError["reason"]) =>
  RevocationError.make({ reason });
const sameStack = Schema.toEquivalence(Stack);
const sameRoute = Schema.toEquivalence(Route);
const strict = { onExcessProperty: "error" } as const;

type Trial = typeof RevocationTrial.Type;
type Trace = typeof RevocationTrace.Type;

function matchesIdentity(trial: Trial, trace: Trace) {
  const { retired, sibling } = trial;
  const { before, original, revocation, removal, absence, replacement } = trace;
  const prefix = "worker:" + trial.context.worker + ":preview:";
  return (
    Schema.toEquivalence(context)(trial.context, trace.context) &&
    sameStack(retired, before.retired.stack) &&
    original.backend === retired.backend &&
    original.previewId === retired.previewId &&
    original.subject === prefix + retired.previewId &&
    revocation.subject === original.subject &&
    revocation.backend === retired.backend &&
    removal.previewId === retired.previewId &&
    absence.previewId === retired.previewId &&
    replacement.origin === retired.origin &&
    replacement.previewId !== retired.previewId &&
    replacement.previewId !== sibling.previewId &&
    replacement.subject === prefix + replacement.previewId
  );
}

function ordered(trace: Trace) {
  const {
    original,
    before,
    revocation,
    beforeRemoval,
    removal,
    afterRemoval,
    absence,
    replacement,
    afterReplacement,
    surviving,
  } = trace;
  return (
    original.issuedAt <= before.at &&
    before.at < revocation.at &&
    revocation.at < beforeRemoval.at &&
    beforeRemoval.at < removal.at &&
    removal.at < afterRemoval.at &&
    afterRemoval.at < absence.at &&
    absence.at < replacement.at &&
    replacement.at < afterReplacement.at &&
    afterReplacement.at < original.expiresAt &&
    afterReplacement.at < trace.sessionExpiresAt &&
    afterReplacement.at < surviving.at
  );
}

export const assessPreviewRevocation = Effect.fn("preview.assessRevocation")(
  function* (registration: unknown, observations: unknown) {
    const trial = yield* Schema.decodeUnknownEffect(RevocationTrial)(
      registration,
      strict,
    ).pipe(Effect.mapError(() => refuse("registration")));
    const trace = yield* Schema.decodeUnknownEffect(RevocationTrace)(
      observations,
      strict,
    ).pipe(Effect.mapError(() => refuse("evidence")));
    const { sibling } = trial;
    const { before, beforeRemoval, afterRemoval, afterReplacement, surviving } =
      trace;
    if (!matchesIdentity(trial, trace)) return yield* refuse("identity");
    if (
      !sameStack(sibling, before.sibling.stack) ||
      !sameStack(sibling, surviving.stack)
    )
      return yield* refuse("sibling");
    if (!ordered(trace) || !(surviving.at <= (yield* Clock.currentTimeMillis)))
      return yield* refuse("timing");
    for (const round of [beforeRemoval, afterRemoval, afterReplacement]) {
      const remaining = new Map(
        trial.routes.map((route) => [route.origin, route]),
      );
      for (const { route } of round.routes) {
        const expected = remaining.get(route.origin);
        if (!expected || !sameRoute(expected, route))
          return yield* refuse("coverage");
        remaining.delete(route.origin);
      }
      if (remaining.size) return yield* refuse("coverage");
    }
    return {
      advisory: true,
      run: trial.context.run,
      checkedAt: surviving.at,
    } as const;
  },
);
