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
// A single synthetic resource with no query, redirects or method overrides.
const path = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^(\/[a-zA-Z0-9_-]+)+$/),
).pipe(Schema.brand("RevocationProbePath"));
const read = Schema.Struct({ method: Schema.Literal("GET"), path });
const write = Schema.Struct({
  method: Schema.Literal("PUT"),
  path,
  bodyDigest: digest.pipe(Schema.brand("RevocationWriteDigest")),
});
const operations = Schema.Struct({ read, write, health: read }).check(
  Schema.makeFilter(
    ({ read, write, health }) =>
      read.path === write.path && read.path !== health.path,
  ),
);
const Route = Schema.Struct({
  previewId,
  backend,
  origin: Origin,
  generation,
  kind: Schema.Literals(["preview", "deployment", "alternate"]),
});
const run = digest.pipe(Schema.brand("RevocationTrialId"));
// Random, non-secret observer references, independent of credential bytes.
const actor = digest.pipe(Schema.brand("RevocationActorRef"));
const client = Schema.Struct({
  issuer: Policy.fields.issuer,
  principal: Principal.check(Schema.isPattern(/^user:/)),
});
const context = Schema.Struct({
  run,
  sessionRef: actor,
  assertionRef: actor,
  controlRef: actor,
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
  operations,
  context,
  retired: Stack,
  sibling: Stack,
  routes: Schema.NonEmptyArray(Route),
}).check(
  Schema.makeFilter(
    ({ context }) =>
      new Set([context.sessionRef, context.assertionRef, context.controlRef])
        .size === 3,
  ),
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
      routes.every(
        (route) =>
          route.generation <= retired.generation &&
          route.previewId === retired.previewId &&
          route.backend === retired.backend,
      ) &&
      previews.length === 1 &&
      previews[0]?.origin === retired.origin &&
      previews[0].generation === retired.generation &&
      retired.generation > 0 &&
      new Set(deployments.map((route) => route.generation)).size ===
        retired.generation + 1 &&
      routes.some((route) => route.kind === "alternate")
    );
  }),
);

const interval = Schema.Struct({ startedAt: at, completedAt: at });
const sample = { run, ...interval.fields };
const success = { ...sample, actor, status: Schema.Literal(200) };
const blocked = { ...sample, status: Schema.Literal(403) };
const pair = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({
    read: Schema.Struct({ ...fields, target: read }),
    write: Schema.Struct({ ...fields, target: write }),
  });
const api = pair({ ...success, backend });
const serving = Schema.Struct({ stack: Stack, ...success, target: read });
const denial = Schema.Struct({
  ...interval.fields,
  health: Schema.Struct({ ...success, backend, target: read }),
  control: api,
  originalSubject: pair({
    ...blocked,
    backend,
    actor,
    decision: Schema.Literal("grant-revoked"),
  }),
  routes: Schema.NonEmptyArray(
    Schema.Struct({
      anonymous: pair({ ...blocked, actor: Schema.Null, route: Route }),
      formerClient: pair({ ...blocked, actor, route: Route }),
    }),
  ),
});

const replacement = {
  origin: Origin,
  previewId,
  backend,
  dataDigest: Stack.fields.dataDigest,
};
const readback = Schema.Struct({ ...success, ...replacement, target: read });
const event = { run, at, previewId };
// Externally verified observations. The same still-valid assertion and client
// session cover the baseline and all denial rounds. Never submit credentials.
export const RevocationTrace = Schema.Struct({
  context,
  original: Schema.Struct({
    previewId,
    subject,
    actor,
    issuer: context.fields.issuer,
    audience: context.fields.audience,
    backend,
    issuedAt: at,
    expiresAt: at,
  }),
  sessionStartedAt: at,
  sessionExpiresAt: at,
  before: Schema.Struct({
    ...interval.fields,
    retired: serving,
    sibling: serving,
    originalSubject: api,
    routes: Schema.NonEmptyArray(pair({ ...success, route: Route })),
  }),
  revocation: Schema.Struct({ run, at, backend, subject }),
  beforeRemoval: denial,
  removal: Schema.Struct({ ...event, state: Schema.Literal("requested") }),
  afterRemoval: denial,
  propagation: Schema.Struct({
    ...event,
    state: Schema.Literal("still-removing"),
    independentlyPresent: Schema.Literal(true),
  }),
  absence: Schema.Struct({
    ...event,
    independentlyAbsent: Schema.Literal(true),
  }),
  replacement: Schema.Struct({ run, at, ...replacement, subject }),
  reuse: readback,
  afterReplacement: Schema.Struct({
    ...denial.fields,
    replacementControl: readback,
  }),
  surviving: serving,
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

type Interval = typeof interval.Type;
type Sample = Interval & {
  readonly run: Trial["context"]["run"];
  readonly actor: Trial["context"]["sessionRef"] | null;
};

function matchesIdentity(trial: Trial, trace: Trace) {
  const { retired, context } = trial;
  const { before, original, revocation, removal, propagation, absence } = trace;
  return (
    Schema.toEquivalence(RevocationTrial.fields.context)(
      context,
      trace.context,
    ) &&
    sameStack(retired, before.retired.stack) &&
    original.actor === context.assertionRef &&
    original.issuer === context.issuer &&
    original.audience === context.audience &&
    original.backend === retired.backend &&
    original.previewId === retired.previewId &&
    original.subject ===
      "worker:" + context.worker + ":preview:" + retired.previewId &&
    revocation.run === context.run &&
    revocation.subject === original.subject &&
    revocation.backend === retired.backend &&
    [removal, propagation, absence].every(
      (event) =>
        event.run === context.run && event.previewId === retired.previewId,
    )
  );
}

function confirmedReuse(
  { retired, sibling, context, operations }: Trial,
  { replacement: r, reuse, afterReplacement }: Trace,
) {
  return (
    r.run === context.run &&
    r.origin === retired.origin &&
    r.subject === "worker:" + context.worker + ":preview:" + r.previewId &&
    [retired, sibling].every(
      (stack) =>
        r.previewId !== stack.previewId &&
        r.backend !== stack.backend &&
        r.dataDigest !== stack.dataDigest,
    ) &&
    [reuse, afterReplacement.replacementControl].every(
      (probe) =>
        probe.run === context.run &&
        probe.actor === context.controlRef &&
        probe.target.path === operations.read.path &&
        probe.previewId === r.previewId &&
        probe.origin === r.origin &&
        probe.backend === r.backend &&
        probe.dataDigest === r.dataDigest,
    )
  );
}

function contains(period: Interval, probe: Interval) {
  return (
    period.startedAt <= probe.startedAt &&
    probe.startedAt <= probe.completedAt &&
    probe.completedAt <= period.completedAt
  );
}
function finalControl(round: Trace["afterReplacement"]) {
  const { replacementControl } = round;
  const stable = round.routes.find(
    (entry) => entry.formerClient.read.route.kind === "preview",
  );
  if (!stable) return false;
  return (
    contains(round, replacementControl) &&
    [stable.anonymous, stable.formerClient].every(
      (pair) =>
        Math.max(pair.read.completedAt, pair.write.completedAt) <=
        replacementControl.startedAt,
    )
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
    propagation,
    absence,
    replacement,
    reuse,
    afterReplacement,
    surviving,
  } = trace;
  return (
    Math.max(original.issuedAt, trace.sessionStartedAt) <= before.startedAt &&
    before.completedAt < revocation.at &&
    revocation.at < beforeRemoval.startedAt &&
    beforeRemoval.completedAt < removal.at &&
    removal.at < afterRemoval.startedAt &&
    afterRemoval.completedAt < propagation.at &&
    propagation.at < absence.at &&
    absence.at < replacement.at &&
    replacement.at < reuse.startedAt &&
    reuse.startedAt <= reuse.completedAt &&
    reuse.completedAt < afterReplacement.startedAt &&
    afterReplacement.completedAt < surviving.startedAt &&
    afterReplacement.completedAt < original.expiresAt &&
    surviving.completedAt < trace.sessionExpiresAt
  );
}

function observed(
  trial: Trial,
  period: Interval,
  probe: Sample,
  expected: Sample["actor"],
) {
  return (
    probe.run === trial.context.run &&
    probe.actor === expected &&
    contains(period, probe)
  );
}
type Operation = { readonly target: typeof read.Type | typeof write.Type };
function registered(trial: Trial, { target }: Operation) {
  return target.method === "GET"
    ? target.path === trial.operations.read.path
    : target.path === trial.operations.write.path &&
        target.bodyDigest === trial.operations.write.bodyDigest;
}

function apiChecks(trial: Trial, trace: Trace) {
  const { controlRef, assertionRef, sessionRef } = trial.context;
  const { before, surviving } = trace;
  const check = (
    period: Interval,
    probe: Sample & { readonly backend: Trial["retired"]["backend"] },
    ref: Sample["actor"],
  ) =>
    probe.backend === trial.retired.backend &&
    observed(trial, period, probe, ref);
  return (
    [before.retired, before.sibling].every(
      (probe) =>
        registered(trial, probe) && observed(trial, before, probe, sessionRef),
    ) &&
    registered(trial, surviving) &&
    observed(trial, surviving, surviving, sessionRef) &&
    Object.values(before.originalSubject).every(
      (probe) => registered(trial, probe) && check(before, probe, assertionRef),
    ) &&
    [trace.beforeRemoval, trace.afterRemoval, trace.afterReplacement].every(
      (round) =>
        round.health.target.path === trial.operations.health.path &&
        check(round, round.health, controlRef) &&
        Object.values(round.control).every(
          (probe) =>
            registered(trial, probe) && check(round, probe, controlRef),
        ) &&
        Object.values(round.originalSubject).every(
          (probe) =>
            registered(trial, probe) && check(round, probe, assertionRef),
        ),
    )
  );
}

function covered(
  trial: Trial,
  round: Trace["before"] | Trace["beforeRemoval"],
) {
  const remaining = new Map(trial.routes.map((route) => [route.origin, route]));
  for (const entry of round.routes) {
    const client = "formerClient" in entry ? entry.formerClient : entry;
    const expected = remaining.get(client.read.route.origin);
    if (!expected) return false;
    const check = (
      probe: Sample & Operation & { readonly route: typeof Route.Type },
      actor: Sample["actor"],
    ) =>
      sameRoute(expected, probe.route) &&
      registered(trial, probe) &&
      observed(trial, round, probe, actor);
    if (
      ![client.read, client.write].every((probe) =>
        check(probe, trial.context.sessionRef),
      )
    )
      return false;
    if (
      "anonymous" in entry &&
      !Object.values(entry.anonymous).every((probe) => check(probe, null))
    )
      return false;
    remaining.delete(expected.origin);
  }
  return remaining.size === 0;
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
    const { before, beforeRemoval, afterRemoval, afterReplacement, surviving } =
      trace;
    if (
      !matchesIdentity(trial, trace) ||
      !confirmedReuse(trial, trace) ||
      !apiChecks(trial, trace)
    )
      return yield* refuse("identity");
    if (
      !sameStack(trial.sibling, before.sibling.stack) ||
      !sameStack(trial.sibling, surviving.stack)
    )
      return yield* refuse("sibling");
    if (
      !ordered(trace) ||
      !(surviving.completedAt <= (yield* Clock.currentTimeMillis))
    )
      return yield* refuse("timing");
    if (
      ![before, beforeRemoval, afterRemoval, afterReplacement].every((round) =>
        covered(trial, round),
      )
    )
      return yield* refuse("coverage");
    if (!finalControl(afterReplacement)) return yield* refuse("timing");
    return {
      advisory: true,
      run: trial.context.run,
      observedAt: surviving.completedAt,
    } as const;
  },
);
