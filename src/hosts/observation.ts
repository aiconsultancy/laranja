import { DateTime, Effect, Schema } from "effect";

import { Generation, Principal, State, Ticket } from "../release/index.ts";
import type { verifier } from "./access.ts";
import { hash } from "./import-site.ts";
import { Origin } from "./release-origin.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const lifetime = 60_000;
const maxIncidents = 10;
const maxJournalBytes = 24 * 1024;
const digest = Ticket.fields.artifactDigest;
const target = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("ObservationTarget"),
);
const timestamp = Schema.Int.check(Schema.isGreaterThan(0));
const failureStatus = Schema.Int.check(
  Schema.isBetween({ minimum: 400, maximum: 599 }),
).pipe(Schema.brand("HttpFailureStatus"));

export const ObservationQuery = Schema.Record(Schema.String, Schema.Never);
export const ObservationInput = Schema.Struct({
  target,
  generation: Generation.check(Schema.isGreaterThan(0)),
  current: digest,
  measuredAt: timestamp.pipe(Schema.brand("ProbeStartedAt")),
  result: Schema.Union([
    Schema.Struct({ kind: Schema.Literal("served"), digest }),
    Schema.Struct({ kind: Schema.Literal("failed"), status: failureStatus }),
    Schema.Struct({ kind: Schema.Literal("unreachable") }),
  ]),
});
const receivedAt = timestamp.pipe(Schema.brand("ReportReceivedAt"));
const fresh = (
  start: typeof ObservationInput.Type.measuredAt,
  received: typeof receivedAt.Type,
) => received >= start && received - start < lifetime;
const reportSchema = Schema.Struct({
  ...ObservationInput.fields,
  receivedAt,
  verifier: Principal,
}).check(
  Schema.makeFilter(({ measuredAt, receivedAt }) =>
    fresh(measuredAt, receivedAt),
  ),
);
type Report = typeof reportSchema.Type;

const verdicts = {
  matched: { status: "healthy", nextAction: "none" },
  "http-failure": { status: "unhealthy", nextAction: "check-route" },
  "wrong-bytes": { status: "unhealthy", nextAction: "check-release" },
  unreachable: { status: "unreachable", nextAction: "check-route" },
  "not-deployed": { status: "unknown", nextAction: "deploy" },
  missing: { status: "unknown", nextAction: "probe" },
  expired: { status: "unknown", nextAction: "probe" },
  revoked: { status: "unknown", nextAction: "probe" },
} as const;

function interpret({ result, current }: Report) {
  switch (result.kind) {
    case "served":
      return result.digest === current ? "matched" : "wrong-bytes";
    case "failed":
      return "http-failure";
    case "unreachable":
      return "unreachable";
  }
}
function matches(
  snapshot: Pick<typeof State.Type, "current" | "generation">,
  other: Pick<typeof State.Type, "current" | "generation">,
) {
  return (
    snapshot.generation === other.generation &&
    snapshot.current === other.current
  );
}

type TargetSnapshot = Pick<
  typeof ObservationInput.Type,
  "target" | "generation"
> &
  Pick<typeof State.Type, "current">;

function sameTarget(snapshot: TargetSnapshot, input: TargetSnapshot) {
  return matches(snapshot, input) && snapshot.target === input.target;
}

const incidentId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("ObservationIncidentId"),
);
const incidentKey = (report: Report) =>
  incidentId.make(hash([report.target, report.measuredAt].join("\0")));
const Incident = Schema.Struct({
  id: incidentId,
  first: reportSchema,
  latest: reportSchema,
  count: Schema.Int.check(Schema.isGreaterThan(0)),
  recovered: Schema.optionalKey(reportSchema),
}).check(
  Schema.makeFilter(
    ({ id, first, latest, count, recovered }) =>
      incidentKey(first) === id &&
      sameTarget(first, latest) &&
      interpret(first) !== "matched" &&
      interpret(latest) !== "matched" &&
      (count === 1
        ? first.measuredAt === latest.measuredAt
        : first.measuredAt < latest.measuredAt) &&
      (!recovered ||
        (sameTarget(first, recovered) &&
          recovered.measuredAt > latest.measuredAt &&
          interpret(recovered) === "matched")),
  ),
);
const incidents = Schema.Array(Incident).check(
  Schema.isMaxLength(maxIncidents),
);
const reliableReport = reportSchema.check(
  Schema.makeFilter(({ result }) => result.kind !== "unreachable"),
);
const journalSchema = Schema.Struct({
  latest: reportSchema,
  lastReliable: Schema.optionalKey(reliableReport),
  incidents,
});
type Journal = typeof journalSchema.Type;

function record(latest: Report, previous: Journal | undefined): Journal {
  const retained = previous?.incidents ?? [];
  const [incident, ...history] = retained;
  const open =
    incident && !incident.recovered && sameTarget(incident.first, latest);
  const lastReliable =
    latest.result.kind === "unreachable" ? previous?.lastReliable : latest;
  const journal = {
    latest,
    ...(lastReliable ? { lastReliable } : {}),
  };
  if (interpret(latest) === "matched")
    return {
      ...journal,
      incidents: open
        ? [{ ...incident, recovered: latest }, ...history]
        : retained,
    };
  const failure = open
    ? { ...incident, latest, count: incident.count + 1 }
    : { id: incidentKey(latest), first: latest, latest, count: 1 };
  return {
    ...journal,
    incidents: open
      ? [failure, ...history]
      : [failure, ...retained.slice(0, maxIncidents - 1)],
  };
}

export const ObservationView = Schema.Struct({
  origin: Origin,
  target,
  generation: Generation,
  current: State.fields.current,
  canReport: Schema.Boolean,
  status: Schema.Literals(["healthy", "unhealthy", "unknown", "unreachable"]),
  reason: Schema.Literals([
    "matched",
    "http-failure",
    "wrong-bytes",
    "unreachable",
    "not-deployed",
    "missing",
    "expired",
    "revoked",
  ]),
  nextAction: Schema.Literals([
    "none",
    "check-route",
    "check-release",
    "probe",
    "deploy",
  ]),
  report: Schema.optionalKey(reportSchema),
  lastReliable: Schema.optionalKey(reliableReport),
  incidents,
}).check(
  Schema.makeFilter((view) => {
    const {
      report,
      reason,
      current,
      generation,
      status,
      nextAction,
      lastReliable,
      incidents,
    } = view;
    if (
      verdicts[reason].status !== status ||
      verdicts[reason].nextAction !== nextAction
    )
      return false;
    if (current === null)
      return (
        generation === 0 &&
        !report &&
        !view.canReport &&
        !lastReliable &&
        incidents.length === 0 &&
        reason === "not-deployed"
      );
    if (generation === 0 || !historyMatches(view, view)) return false;
    if (!report)
      return (
        reason === "missing" || reason === "expired" || reason === "revoked"
      );
    return sameTarget(view, report) && reason === interpret(report);
  }),
);

function historyMatches(
  snapshot: TargetSnapshot,
  { lastReliable, incidents }: Pick<Journal, "lastReliable" | "incidents">,
) {
  const belongs = (report: Report) =>
    report.generation < snapshot.generation || sameTarget(snapshot, report);
  return (
    (!lastReliable || belongs(lastReliable)) &&
    incidents.every(({ first }) => belongs(first))
  );
}

const reject = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const unavailable = () => reject(503);
const conflict = () => reject(409);
const stored = Schema.fromJsonString(journalSchema);

function journalConflict(
  snapshot: TargetSnapshot,
  targetFor: (
    state: Pick<TargetSnapshot, "current" | "generation">,
  ) => TargetSnapshot["target"],
  journal: Journal | undefined,
) {
  if (!journal) return;
  const { latest, lastReliable, incidents } = journal;
  if (latest.generation > snapshot.generation) return conflict();
  const scoped = (sample: Report) => sample.target === targetFor(sample);
  if (
    !scoped(latest) ||
    (latest.generation === snapshot.generation &&
      !sameTarget(snapshot, latest)) ||
    !historyMatches(latest, journal) ||
    (lastReliable && !scoped(lastReliable)) ||
    !incidents.every(({ first }) => scoped(first))
  )
    return unavailable();
  return undefined;
}
const load = Effect.fn("observation.load")(function* (
  store: Store,
  key: string,
) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  if (!item) return;
  if (item.size > maxJournalBytes) return yield* Effect.fail(unavailable());
  const raw = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: unavailable,
  });
  const journal = yield* Schema.decodeEffect(stored)(raw, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(unavailable));
  return { journal, etag: item.etag };
});

const save = Effect.fn("observation.save")(function* (
  store: Store,
  key: string,
  actor: Actor,
  previous: Effect.Success<ReturnType<typeof load>>,
  input: typeof ObservationInput.Type,
) {
  const time = receivedAt.make((yield* DateTime.now).epochMilliseconds);
  if (
    !fresh(input.measuredAt, time) ||
    (previous &&
      sameTarget(previous.journal.latest, input) &&
      input.measuredAt <= previous.journal.latest.measuredAt)
  )
    return yield* Effect.fail(conflict());
  const report = { ...input, receivedAt: time, verifier: actor.principal };
  const journal = record(report, previous?.journal);
  const value = yield* Schema.encodeEffect(stored)(journal).pipe(
    Effect.mapError(unavailable),
  );
  if (value.length > maxJournalBytes) return yield* Effect.fail(unavailable());
  const saved = yield* Effect.tryPromise({
    try: () =>
      store.put(key, value, {
        onlyIf: previous
          ? { etagMatches: previous.etag }
          : { etagDoesNotMatch: "*" },
      }),
    catch: unavailable,
  });
  if (!saved) return yield* Effect.fail(conflict());
  return journal;
});

function history(
  actor: Actor,
  journal: Journal | undefined,
  now: DateTime.Utc,
) {
  const trusted = (report: Report) =>
    report.receivedAt <= now.epochMilliseconds &&
    actor.canObserve(report.verifier);
  const lastReliable = journal?.lastReliable;
  return {
    ...(lastReliable && trusted(lastReliable) ? { lastReliable } : {}),
    incidents: (journal?.incidents ?? []).filter(
      ({ first, latest, recovered }) =>
        trusted(first) && trusted(latest) && (!recovered || trusted(recovered)),
    ),
  };
}

function visible(
  actor: Actor,
  snapshot: TargetSnapshot,
  report: Report | undefined,
  now: DateTime.Utc,
) {
  if (!report || !sameTarget(snapshot, report))
    return { reason: "missing" } as const;
  if (!actor.canObserve(report.verifier)) return { reason: "revoked" } as const;
  if (
    report.receivedAt > now.epochMilliseconds ||
    now.epochMilliseconds - report.measuredAt >= lifetime
  )
    return { reason: "expired" } as const;
  return { reason: interpret(report), report } as const;
}

// Observations are short-lived reports from an independent verifier. They
// neither change release state nor authorise a promotion or automatic recovery.
export function observation(
  store: Store,
  actor: Actor,
  readState: () => Effect.Effect<typeof State.Type, Response>,
) {
  const run = Effect.fn("observation.check")(function* (
    input?: typeof ObservationInput.Type,
  ): Effect.fn.Return<typeof ObservationView.Type, Response> {
    const scope = actor.changeScope;
    if (!scope || !actor.allowed("status"))
      return yield* Effect.fail(reject(403));
    const permitted = actor.canObserve(actor.principal);
    if (input && !permitted) return yield* Effect.fail(reject(403));
    const { current, generation } = yield* readState();
    const origin = yield* Schema.decodeEffect(Origin)(actor.requestOrigin).pipe(
      Effect.mapError(unavailable),
    );
    const namespace = [
      actor.issuer,
      actor.audience,
      scope.organizationId,
      scope.projectId,
      "production",
      origin,
    ];
    const targetFor = (
      state: Pick<typeof State.Type, "current" | "generation">,
    ) =>
      target.make(
        hash([...namespace, state.generation, state.current].join("\0")),
      );
    const snapshot = {
      target: targetFor({ current, generation }),
      origin,
      generation,
      current,
      canReport: permitted && current !== null,
    };
    if (input && !sameTarget(snapshot, input))
      return yield* Effect.fail(conflict());
    if (!current)
      return {
        ...snapshot,
        ...verdicts["not-deployed"],
        reason: "not-deployed",
        incidents: [],
      };
    const key = "observation-journals/" + hash(namespace.join("\0"));
    const previous = yield* load(store, key);
    const invalid = journalConflict(snapshot, targetFor, previous?.journal);
    if (invalid) return yield* Effect.fail(invalid);
    const journal = input
      ? yield* save(store, key, actor, previous, input)
      : previous?.journal;
    // A racing release may leave a report for the previous target. Never
    // show it as proof for the new generation, even after rollback to its bytes.
    if (!matches(snapshot, yield* readState()))
      return yield* Effect.fail(conflict());
    const now = yield* DateTime.now;
    const evidence = visible(actor, snapshot, journal?.latest, now);
    return {
      ...snapshot,
      ...history(actor, journal, now),
      ...evidence,
      ...verdicts[evidence.reason],
    };
  });
  return {
    get: (_input: typeof ObservationQuery.Type) => run(),
    report: (input: typeof ObservationInput.Type) => run(input),
  };
}
