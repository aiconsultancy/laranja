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
const apiOrigin = Schema.String.check(
  Schema.makeFilter((url) => Schema.is(Origin)(url)),
).pipe(Schema.brand("PreviewApiOrigin"));
const apiTarget = { backend, apiOrigin };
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
  apiOrigin,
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
    ({ retired, sibling, operations }) =>
      retired.candidateId !== sibling.candidateId &&
      retired.previewId !== sibling.previewId &&
      retired.backend !== sibling.backend &&
      new Set<string>([
        retired.dataDigest,
        sibling.dataDigest,
        operations.write.bodyDigest,
      ]).size === 3,
  ),
  Schema.makeFilter(({ apiOrigin, retired, sibling, routes }) => {
    const origins = new Set<string>([
      apiOrigin,
      sibling.origin,
      ...routes.map((route) => route.origin),
    ]);
    const deployments = routes.filter((route) => route.kind === "deployment");
    const previews = routes.filter((route) => route.kind === "preview");
    return (
      origins.size === routes.length + 2 &&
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
const api = pair({ ...success, ...apiTarget });
const serving = Schema.Struct({ stack: Stack, ...success, target: read });
const denial = Schema.Struct({
  ...interval.fields,
  health: Schema.Struct({ ...success, ...apiTarget, target: read }),
  sibling: serving,
  control: api,
  originalSubject: pair({
    ...blocked,
    ...apiTarget,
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
    ...apiTarget,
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
  revocation: Schema.Struct({ run, at, ...apiTarget, subject }),
  clientRevocation: Schema.Struct({
    ...event,
    actor,
    scope: Schema.Literal("registered-origins"),
  }),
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

const phases = [
  "before",
  "beforeRemoval",
  "afterRemoval",
  "afterReplacement",
] as const;
export class RevocationError extends Schema.TaggedError<RevocationError>()(
  "RevocationError",
  {
    apiProbe: Schema.optionalKey(
      Schema.Struct({
        phase: Schema.Literals(phases),
        role: Schema.Literals(["health", "control", "originalSubject"]),
        method: Schema.Literals(["GET", "PUT"]),
      }),
    ),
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
  const {
    before,
    original,
    revocation,
    clientRevocation,
    removal,
    propagation,
    absence,
  } = trace;
  return (
    Schema.toEquivalence(RevocationTrial.fields.context)(
      context,
      trace.context,
    ) &&
    sameStack(retired, before.retired.stack) &&
    original.actor === context.assertionRef &&
    original.issuer === context.issuer &&
    original.audience === context.audience &&
    original.previewId === retired.previewId &&
    [original, revocation].every(
      (record) =>
        record.backend === retired.backend &&
        record.apiOrigin === trial.apiOrigin,
    ) &&
    original.subject ===
      "worker:" + context.worker + ":preview:" + retired.previewId &&
    revocation.run === context.run &&
    revocation.subject === original.subject &&
    clientRevocation.actor === context.sessionRef &&
    [clientRevocation, removal, propagation, absence].every(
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
    String(r.dataDigest) !== operations.write.bodyDigest &&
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
    probe.startedAt < probe.completedAt &&
    probe.completedAt <= period.completedAt
  );
}
function markerOrder({ before, afterReplacement: round }: Trace) {
  // Read the original marker before writing it. Check reuse only after all
  // final-round requests which could change that marker have completed.
  const baseline = Math.max(
    before.retired.completedAt,
    before.sibling.completedAt,
  );
  const control = round.replacementControl;
  return (
    baseline < before.originalSubject.write.startedAt &&
    before.routes.every((pair) => baseline < pair.write.startedAt) &&
    contains(round, control) &&
    [
      round.control,
      round.originalSubject,
      ...round.routes.flatMap((entry) => [entry.anonymous, entry.formerClient]),
    ].every(
      (pair) =>
        Math.max(pair.read.completedAt, pair.write.completedAt) <
        control.startedAt,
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
    Math.max(original.issuedAt, trace.sessionStartedAt) < before.startedAt &&
    before.completedAt < revocation.at &&
    revocation.at < trace.clientRevocation.at &&
    trace.clientRevocation.at < beforeRemoval.startedAt &&
    beforeRemoval.completedAt < removal.at &&
    removal.at < afterRemoval.startedAt &&
    afterRemoval.completedAt < propagation.at &&
    propagation.at < absence.at &&
    absence.at < replacement.at &&
    replacement.at < reuse.startedAt &&
    reuse.startedAt < reuse.completedAt &&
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

function apiError(trial: Trial, trace: Trace) {
  const { controlRef, assertionRef, run } = trial.context;
  for (const phase of phases) {
    const period = trace[phase];
    const probes = [
      ["originalSubject", period.originalSubject.read],
      ["originalSubject", period.originalSubject.write],
      ...("control" in period
        ? ([
            ["health", period.health],
            ["control", period.control.read],
            ["control", period.control.write],
          ] as const)
        : []),
    ] as const;
    for (const [role, probe] of probes) {
      const apiProbe = { phase, role, method: probe.target.method };
      if (!contains(period, probe))
        return RevocationError.make({ reason: "timing", apiProbe });
      const actor = role === "originalSubject" ? assertionRef : controlRef;
      const target =
        role === "health"
          ? probe.target.path === trial.operations.health.path
          : registered(trial, probe);
      if (
        probe.run !== run ||
        probe.actor !== actor ||
        probe.backend !== trial.retired.backend ||
        probe.apiOrigin !== trial.apiOrigin ||
        !target
      )
        return RevocationError.make({ reason: "identity", apiProbe });
    }
  }
  return undefined;
}

function sessionChecks(trial: Trial, trace: Trace) {
  const { before, surviving } = trace;
  const check = (period: Interval, probe: typeof serving.Type) =>
    registered(trial, probe) &&
    observed(trial, period, probe, trial.context.sessionRef);
  return (
    check(before, before.retired) &&
    check(surviving, surviving) &&
    phases.every((phase) => check(trace[phase], trace[phase].sibling))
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
    const { surviving } = trace;
    if (
      !matchesIdentity(trial, trace) ||
      !confirmedReuse(trial, trace) ||
      !sessionChecks(trial, trace)
    )
      return yield* refuse("identity");
    const failure = apiError(trial, trace);
    if (failure) return yield* failure;
    if (
      !sameStack(trial.sibling, surviving.stack) ||
      !phases.every((phase) =>
        sameStack(trial.sibling, trace[phase].sibling.stack),
      )
    )
      return yield* refuse("sibling");
    if (
      !ordered(trace) ||
      !(surviving.completedAt <= (yield* Clock.currentTimeMillis))
    )
      return yield* refuse("timing");
    if (!phases.every((phase) => covered(trial, trace[phase])))
      return yield* refuse("coverage");
    if (!markerOrder(trace)) return yield* refuse("timing");
    return {
      advisory: true,
      run: trial.context.run,
      observedAt: surviving.completedAt,
    } as const;
  },
);
