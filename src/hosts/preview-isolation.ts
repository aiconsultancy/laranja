import { Clock, Effect, Schema } from "effect";

import { RevocationTrace, RevocationTrial } from "./preview-revocation.ts";

const { context, retired, operations, apiOrigin } = RevocationTrial.fields;
const {
  candidateId,
  generation,
  previewId,
  backend,
  storeId,
  origin,
  dataDigest,
} = retired.fields;
const { issuer, audience, run } = context.fields;
const { read, write } = operations.fields;
const { sessionStartedAt, sessionExpiresAt, surviving, original } =
  RevocationTrace.fields;
const { startedAt, completedAt, actor, status } = surviving.fields;

export const IsolationRegistration = Schema.Struct({
  trial: RevocationTrial,
  siblingDeployment: origin,
  siblingApi: apiOrigin,
  siblingAudience: audience,
});

const destination = Schema.Struct({
  candidateId,
  generation,
  previewId,
  backend,
  storeId,
  apiOrigin,
  audience,
});
const sample = { run, startedAt, completedAt, actor, status, destination };
const viaWorker = { origin, issuer, subject: original.fields.subject };
const get = {
  ...sample,
  target: read,
  dataDigest,
  mutationApplied: Schema.Literal(false),
};
const client = Schema.Struct({ ...get, ...viaWorker });
const reads = Schema.Struct({
  preview: client,
  deployment: client,
  // A separate control checks the actual row and counts the marker across
  // the store. A successful response alone cannot establish uniqueness.
  control: Schema.Struct({
    ...get,
    rowsAtPath: Schema.Literal(1),
    marker: write.fields.bodyDigest,
    markerRows: Schema.Literals([0, 1]),
  }),
});
const round = Schema.Struct({ retired: reads, sibling: reads });
export function firstIsolationRead({ retired, sibling }: typeof round.Type) {
  return [retired, sibling]
    .flatMap(({ control, preview, deployment }) => [
      control.startedAt,
      preview.startedAt,
      deployment.startedAt,
    ])
    .reduce((first, next) => (next < first ? next : first));
}

const put = {
  ...sample,
  ...viaWorker,
  target: write,
  outOfScopeMutations: Schema.Literal(false),
};
export const IsolationTrace = Schema.Struct({
  registration: IsolationRegistration,
  sessionStartedAt,
  sessionExpiresAt,
  before: round,
  applied: Schema.Struct({ ...put, mutationApplied: Schema.Literal(true) }),
  afterWrite: round,
  replay: Schema.Struct({ ...put, mutationApplied: Schema.Literal(false) }),
  afterReplay: round,
  // Independent complete audit over both stores, including delayed effects.
  audit: Schema.Struct({
    run,
    startedAt,
    completedAt,
    bothActiveThroughout: Schema.Literal(true),
    allEffectsAccountedFor: Schema.Literal(true),
    stores: Schema.Tuple([storeId, storeId]),
    mutations: Schema.Tuple([
      Schema.Struct({ storeId, actor, origin, at: completedAt, target: write }),
    ]),
  }),
});

export class IsolationError extends Schema.TaggedError<IsolationError>()(
  "IsolationError",
  {
    reason: Schema.Literals([
      "registration",
      "evidence",
      "identity",
      "timing",
      "isolation",
    ]),
  },
) {}
type Registration = typeof IsolationRegistration.Type;
type Trace = typeof IsolationTrace.Type;
const refuse = (reason: IsolationError["reason"]) =>
  IsolationError.make({ reason });
const strict = { onExcessProperty: "error" } as const;
const sameRegistration = Schema.toEquivalence(IsolationRegistration);
const sameTarget = Schema.toEquivalence(destination);
const sameWrite = Schema.toEquivalence(write);

function targets({
  trial,
  siblingApi,
  siblingAudience,
  siblingDeployment,
}: Registration) {
  const current = trial.routes.filter(
    (route) =>
      route.kind === "deployment" &&
      route.generation === trial.retired.generation,
  );
  const origins = [
    trial.apiOrigin,
    trial.sibling.origin,
    siblingApi,
    siblingDeployment,
    ...trial.routes.map((route) => route.origin),
  ];
  const ids = [
    trial.context.worker,
    trial.context.account,
    ...[trial.retired, trial.sibling].flatMap((stack) => [
      stack.previewId,
      stack.backend,
      stack.storeId,
    ]),
  ];
  if (
    current.length !== 1 ||
    !current[0] ||
    new Set(origins).size !== origins.length ||
    origins.some(
      (value: string) =>
        value === trial.context.issuer || value === trial.context.client.issuer,
    ) ||
    new Set(ids.map((id) => id.toLowerCase())).size !== ids.length ||
    siblingAudience === trial.context.audience
  )
    return;
  const target = (
    stack: typeof retired.Type,
    api: typeof apiOrigin.Type,
    aud: typeof audience.Type,
    deployment: typeof origin.Type,
  ) => {
    const { origin, dataDigest, ...identity } = stack;
    return {
      preview: origin,
      deployment,
      seed: dataDigest,
      subject: original.fields.subject.make(
        "worker:" + trial.context.worker + ":preview:" + stack.previewId,
      ),
      destination: { ...identity, apiOrigin: api, audience: aud },
    };
  };
  return {
    retired: target(
      trial.retired,
      trial.apiOrigin,
      trial.context.audience,
      current[0].origin,
    ),
    sibling: target(
      trial.sibling,
      siblingApi,
      siblingAudience,
      siblingDeployment,
    ),
  };
}
type Targets = NonNullable<ReturnType<typeof targets>>;

function matchesWorker(
  context: typeof RevocationTrial.Type.context,
  target: Targets["retired"],
  route: "preview" | "deployment",
  probe: typeof client.Type | Trace["applied"] | Trace["replay"],
) {
  return (
    probe.run === context.run &&
    probe.actor === context.sessionRef &&
    probe.origin === target[route] &&
    probe.issuer === context.issuer &&
    probe.subject === target.subject &&
    sameTarget(probe.destination, target.destination)
  );
}

function checkReads(
  trial: typeof RevocationTrial.Type,
  expected: Targets,
  reads: typeof round.Type,
  phase: "before" | "afterWrite" | "afterReplay",
) {
  const { context, operations } = trial;
  for (const key of ["retired", "sibling"] as const) {
    const sample = reads[key];
    const target = expected[key];
    const { control } = sample;
    const marked = key === "retired" && phase !== "before";
    const digest = marked
      ? dataDigest.make(operations.write.bodyDigest)
      : target.seed;
    if (
      !matchesWorker(context, target, "preview", sample.preview) ||
      !matchesWorker(context, target, "deployment", sample.deployment) ||
      control.run !== context.run ||
      control.actor !== context.controlRef ||
      !sameTarget(control.destination, target.destination)
    )
      return refuse("identity");
    if (
      control.marker !== operations.write.bodyDigest ||
      control.markerRows !== (marked ? 1 : 0)
    )
      return refuse("isolation");
    for (const result of [sample.preview, sample.deployment, control]) {
      if (
        result.target.path !== operations.read.path ||
        result.dataDigest !== digest
      )
        return refuse("isolation");
    }
  }
  return undefined;
}

function consistent(
  trial: typeof RevocationTrial.Type,
  expected: Targets,
  trace: Trace,
) {
  const { context, operations } = trial;
  const { applied, replay, audit } = trace;
  const [change] = audit.mutations;
  return (
    matchesWorker(context, expected.retired, "preview", applied) &&
    matchesWorker(context, expected.retired, "deployment", replay) &&
    audit.run === context.run &&
    audit.stores[0] === trial.retired.storeId &&
    audit.stores[1] === trial.sibling.storeId &&
    change.storeId === trial.retired.storeId &&
    change.actor === applied.actor &&
    change.origin === applied.origin &&
    [change, applied, replay].every((entry) =>
      sameWrite(operations.write, entry.target),
    )
  );
}

function timely(trace: Trace, now: typeof completedAt.Type) {
  const { before, applied, afterWrite, replay, afterReplay, audit } = trace;
  const [{ at }] = audit.mutations;
  const windows = [
    [before, audit.startedAt, applied.startedAt],
    [afterWrite, applied.completedAt, replay.startedAt],
    [afterReplay, replay.completedAt, audit.completedAt],
  ] as const;
  return (
    trace.sessionStartedAt < audit.startedAt &&
    applied.startedAt < at &&
    at < applied.completedAt &&
    replay.startedAt < replay.completedAt &&
    audit.completedAt < trace.sessionExpiresAt &&
    audit.completedAt <= now &&
    now - audit.startedAt <= 60_000 &&
    windows.every(([round, from, until]) =>
      [round.retired, round.sibling].every(({ preview, deployment, control }) =>
        [preview, deployment, control].every(
          (read) =>
            from < read.startedAt &&
            read.startedAt < read.completedAt &&
            read.completedAt < until,
        ),
      ),
    )
  );
}

// Compare externally authenticated facts only. No admission or release decision.
export const assessPreviewIsolation = Effect.fn("preview.assessIsolation")(
  function* (registration: unknown, evidence: unknown) {
    const source = yield* Schema.decodeUnknownEffect(IsolationRegistration)(
      registration,
      strict,
    ).pipe(Effect.mapError(() => refuse("registration")));
    const expected = targets(source);
    if (!expected) return yield* refuse("registration");
    const trace = yield* Schema.decodeUnknownEffect(IsolationTrace)(
      evidence,
      strict,
    ).pipe(Effect.mapError(() => refuse("evidence")));
    const { trial } = source;
    if (
      !sameRegistration(source, trace.registration) ||
      !consistent(trial, expected, trace)
    )
      return yield* refuse("identity");
    for (const phase of ["before", "afterWrite", "afterReplay"] as const) {
      const failure = checkReads(trial, expected, trace[phase], phase);
      if (failure) return yield* failure;
    }
    const now = yield* Schema.decodeEffect(completedAt)(
      yield* Clock.currentTimeMillis,
    ).pipe(Effect.mapError(() => refuse("timing")));
    if (!timely(trace, now)) return yield* refuse("timing");
    return {
      advisory: true,
      run: trace.audit.run,
      observedAt: trace.audit.completedAt,
    } as const;
  },
);
