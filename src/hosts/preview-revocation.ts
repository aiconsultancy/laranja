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
const storeId = id.pipe(Schema.brand("PreviewStoreId"));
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
  storeId,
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
      retired.storeId !== sibling.storeId &&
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
const successfulRead = {
  ...success,
  target: read,
  mutationApplied: Schema.Literal(false),
};
// A 403 alone says nothing about disclosure or a write that took effect.
// The observer authenticates each response and its request-specific audit.
const blocked = {
  ...sample,
  status: Schema.Literal(403),
  protectedDataDisclosed: Schema.Literal(false),
  mutationApplied: Schema.Literal(false),
};
const denied = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({
    read: Schema.Struct({ ...blocked, ...fields, target: read }),
    write: Schema.Struct({ ...blocked, ...fields, target: write }),
  });
const allowed = <F extends Schema.Struct.Fields>(fields: F) =>
  Schema.Struct({
    read: Schema.Struct({
      ...successfulRead,
      ...fields,
      storeId,
      dataDigest: Stack.fields.dataDigest,
    }),
    write: Schema.Struct({
      ...success,
      ...fields,
      target: write,
      storeId,
      mutationApplied: Schema.Literal(true),
      outOfScopeMutations: Schema.Literal(false),
    }),
  });
const accessDenial = {
  route: Route,
  decision: Schema.Literal("access-denied"),
};
export const AnonymousRouteDenial = denied({
  ...accessDenial,
  actor: Schema.Null,
});
// Anonymous callers and client sessions have no direct API grant,
// even while the preview is open.
const apiAccess = { ...apiTarget, decision: Schema.Literal("access-denied") };
const clientProbes = {
  anonymousApi: denied({ ...apiAccess, actor: Schema.Null }),
  clientApi: denied({ ...apiAccess, actor }),
};
const serving = Schema.Struct({ stack: Stack, ...successfulRead });
// A control interval attests continuous availability, not one slow request.
const continuous = { verifiedThroughout: Schema.Literal(true) };
const denial = Schema.Struct({
  ...clientProbes,
  ...interval.fields,
  health: Schema.Struct({
    ...successfulRead,
    ...apiTarget,
    ...continuous,
  }),
  sibling: Schema.Struct({ ...serving.fields, ...continuous }),
  control: allowed({ ...apiTarget, ...continuous }),
  originalSubject: denied({
    ...apiTarget,
    actor,
    decision: Schema.Literal("grant-revoked"),
  }),
  routes: Schema.NonEmptyArray(
    Schema.Struct({
      anonymous: AnonymousRouteDenial,
      formerClient: denied({ ...accessDenial, actor }),
    }),
  ),
});

const replacement = {
  origin: Origin,
  previewId,
  backend,
  storeId,
  dataDigest: Stack.fields.dataDigest,
};
const readback = Schema.Struct({ ...successfulRead, ...replacement });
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
    ...clientProbes,
    ...interval.fields,
    retired: serving,
    sibling: serving,
    originalSubject: allowed(apiTarget),
    routes: Schema.NonEmptyArray(
      Schema.Struct({
        ...allowed({ route: Route }).fields,
        anonymous: AnonymousRouteDenial,
      }),
    ),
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
    ...sample,
    ...continuous,
    previewId,
    state: Schema.Literal("propagating"),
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
    replacementServing: Schema.Struct({ ...readback.fields, ...continuous }),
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
    edgeProbe: Schema.optionalKey(
      Schema.Struct({
        phase: Schema.Literals([...phases, "surviving"]),
        origin: Origin,
        method: Schema.Literals(["GET", "PUT"]),
      }),
    ),
    apiProbe: Schema.optionalKey(
      Schema.Struct({
        phase: Schema.Literals(phases),
        role: Schema.Literals([
          "health",
          "control",
          "originalSubject",
          "anonymousApi",
          "clientApi",
        ]),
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
        r.storeId !== stack.storeId &&
        r.dataDigest !== stack.dataDigest,
    ) &&
    [
      reuse,
      afterReplacement.replacementServing,
      afterReplacement.replacementControl,
    ].every(
      (probe) =>
        probe.run === context.run &&
        probe.actor === context.controlRef &&
        probe.target.path === operations.read.path &&
        probe.previewId === r.previewId &&
        probe.origin === r.origin &&
        probe.backend === r.backend &&
        probe.storeId === r.storeId &&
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

function deniedPairs(round: Trace["beforeRemoval"]) {
  return [
    round.originalSubject,
    round.anonymousApi,
    round.clientApi,
    ...round.routes.flatMap((entry) => [entry.anonymous, entry.formerClient]),
  ];
}
function markerOrder({ before, afterReplacement: round }: Trace) {
  // Finish all baseline reads before any PUT changes the resource.
  const baseline = before.routes.reduce(
    (last, pair) =>
      Math.max(last, pair.read.completedAt, pair.anonymous.read.completedAt),
    Math.max(
      before.retired.completedAt,
      before.sibling.completedAt,
      before.originalSubject.read.completedAt,
      before.anonymousApi.read.completedAt,
      before.clientApi.read.completedAt,
    ),
  );
  const control = round.replacementControl;
  return (
    baseline < before.originalSubject.write.startedAt &&
    baseline < before.anonymousApi.write.startedAt &&
    baseline < before.clientApi.write.startedAt &&
    before.routes.every(
      (pair) =>
        baseline < pair.write.startedAt &&
        baseline < pair.anonymous.write.startedAt,
    ) &&
    round.replacementServing.startedAt === round.startedAt &&
    round.replacementServing.completedAt === round.completedAt &&
    contains(round, control) &&
    [round.control, ...deniedPairs(round)].every(
      (pair) =>
        Math.max(pair.read.completedAt, pair.write.completedAt) <
        control.startedAt,
    )
  );
}

// An accepted removal request can remain queued. Only the authenticated
// active propagation window can establish when the second round ran.
function duringPropagation({
  removal,
  propagation,
  afterRemoval,
  absence,
}: Trace) {
  return (
    removal.at < propagation.startedAt &&
    propagation.startedAt < afterRemoval.startedAt &&
    afterRemoval.completedAt < propagation.completedAt &&
    propagation.completedAt < absence.at
  );
}

function ordered(trace: Trace) {
  const {
    original,
    before,
    revocation,
    beforeRemoval,
    removal,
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
    duringPropagation(trace) &&
    absence.at < replacement.at &&
    replacement.at < reuse.startedAt &&
    reuse.startedAt < reuse.completedAt &&
    reuse.completedAt < afterReplacement.startedAt &&
    afterReplacement.completedAt < surviving.startedAt &&
    afterReplacement.completedAt < original.expiresAt &&
    surviving.completedAt < trace.sessionExpiresAt
  );
}

function duringControls(round: Trace["beforeRemoval"]) {
  const controls = [
    round.health,
    round.control.read,
    round.control.write,
    round.sibling,
  ];
  const covered = (probe: Interval) =>
    controls.every((span) => contains(span, probe));
  return deniedPairs(round).every(
    (pair) => covered(pair.read) && covered(pair.write),
  );
}

function observed(trial: Trial, probe: Sample, expected: Sample["actor"]) {
  return probe.run === trial.context.run && probe.actor === expected;
}
type Operation = { readonly target: typeof read.Type | typeof write.Type };
function registered(trial: Trial, { target }: Operation) {
  return target.method === "GET"
    ? target.path === trial.operations.read.path
    : target.path === trial.operations.write.path &&
        target.bodyDigest === trial.operations.write.bodyDigest;
}

function apiError(trial: Trial, trace: Trace) {
  const { controlRef, assertionRef, sessionRef, run } = trial.context;
  const actors = {
    originalSubject: assertionRef,
    control: controlRef,
    health: controlRef,
    anonymousApi: null,
    clientApi: sessionRef,
  };
  for (const phase of phases) {
    const period = trace[phase];
    const probes = [
      ["anonymousApi", period.anonymousApi.read],
      ["anonymousApi", period.anonymousApi.write],
      ["clientApi", period.clientApi.read],
      ["clientApi", period.clientApi.write],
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
      const actor = actors[role];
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

function sessionError(trial: Trial, trace: Trace) {
  const { before, surviving } = trace;
  const checks = [
    ["before", before, before.retired, trial.retired],
    ["surviving", surviving, surviving, trial.sibling],
    ...phases.map(
      (phase) =>
        [phase, trace[phase], trace[phase].sibling, trial.sibling] as const,
    ),
  ] as const;
  for (const [phase, period, probe, stack] of checks) {
    const edgeProbe = {
      phase,
      origin: stack.origin,
      method: probe.target.method,
    };
    if (!contains(period, probe))
      return RevocationError.make({ reason: "timing", edgeProbe });
    if (
      !registered(trial, probe) ||
      !observed(trial, probe, trial.context.sessionRef)
    )
      return RevocationError.make({ reason: "identity", edgeProbe });
    if (!sameStack(stack, probe.stack))
      return RevocationError.make({
        reason:
          stack.previewId === trial.sibling.previewId ? "sibling" : "identity",
        edgeProbe,
      });
  }
  return undefined;
}

function routeError(
  trial: Trial,
  trace: Trace,
  phase: (typeof phases)[number],
) {
  const round = trace[phase];
  const remaining = new Map(trial.routes.map((route) => [route.origin, route]));
  for (const entry of round.routes) {
    const client = "formerClient" in entry ? entry.formerClient : entry;
    const expected = remaining.get(client.read.route.origin);
    if (!expected) return refuse("coverage");
    const probes = [
      [client.read, trial.context.sessionRef],
      [client.write, trial.context.sessionRef],
      [entry.anonymous.read, null],
      [entry.anonymous.write, null],
    ] as const;
    for (const [probe, actor] of probes) {
      const edgeProbe = {
        phase,
        origin: expected.origin,
        method: probe.target.method,
      };
      if (!contains(round, probe))
        return RevocationError.make({ reason: "timing", edgeProbe });
      if (!sameRoute(expected, probe.route))
        return RevocationError.make({ reason: "coverage", edgeProbe });
      if (!registered(trial, probe) || !observed(trial, probe, actor))
        return RevocationError.make({ reason: "identity", edgeProbe });
    }
    remaining.delete(expected.origin);
  }
  return remaining.size === 0 ? undefined : refuse("coverage");
}

function roundError(trial: Trial, trace: Trace) {
  for (const phase of phases) {
    const round = trace[phase];
    const invalid = routeError(trial, trace, phase);
    if (invalid) return invalid;
    const checking = "control" in round;
    if (checking && !duringControls(round)) return refuse("timing");
    const allowed = checking
      ? [round.control]
      : [round.originalSubject, ...round.routes];
    const expectedDigest = checking
      ? trial.operations.write.bodyDigest
      : trial.retired.dataDigest;
    if (
      !allowed.every(
        ({ read, write }) =>
          read.storeId === trial.retired.storeId &&
          write.storeId === trial.retired.storeId &&
          read.dataDigest === expectedDigest,
      )
    )
      return refuse("evidence");
  }
  return undefined;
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
    if (!matchesIdentity(trial, trace) || !confirmedReuse(trial, trace))
      return yield* refuse("identity");
    const failure =
      apiError(trial, trace) ??
      sessionError(trial, trace) ??
      roundError(trial, trace);
    if (failure) return yield* failure;
    if (
      !ordered(trace) ||
      !(surviving.completedAt <= (yield* Clock.currentTimeMillis))
    )
      return yield* refuse("timing");
    if (!markerOrder(trace)) return yield* refuse("timing");
    return {
      advisory: true,
      run: trial.context.run,
      observedAt: surviving.completedAt,
    } as const;
  },
);
