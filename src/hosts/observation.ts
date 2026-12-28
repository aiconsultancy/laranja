import { DateTime, Effect, Schema } from "effect";

import { Generation, Principal, State, Ticket } from "../release/index.ts";
import type { verifier } from "./access.ts";
import { hash } from "./import-site.ts";
import { Origin } from "./release-origin.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const lifetime = 60_000;
const maxIncidents = 10;
// Ten fully populated incidents with 143-byte principals fit the byte cap.
const maxParticipants = 4;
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
  "not-deployed": { status: "unknown", nextAction: "check-release-status" },
  missing: { status: "unknown", nextAction: "probe" },
  expired: { status: "unknown", nextAction: "probe" },
  revoked: { status: "unknown", nextAction: "probe" },
} as const;

function verdict(reason: keyof typeof verdicts, canReport: boolean) {
  const { status, nextAction } = verdicts[reason];
  return {
    status,
    nextAction:
      nextAction === "probe" && !canReport ? "ask-verifier" : nextAction,
  } as const;
}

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
const participants = Schema.Array(Principal).check(
  Schema.isMinLength(1),
  Schema.isMaxLength(maxParticipants),
);
const recordedIncident = Schema.Struct({
  incident: Incident,
  participants,
}).check(
  Schema.makeFilter(
    ({ incident, participants }) =>
      new Set(participants).size === participants.length &&
      participants.includes(incident.first.verifier) &&
      participants.includes(incident.latest.verifier),
  ),
);
const journalSchema = Schema.Struct({
  latest: reportSchema,
  lastReliable: Schema.optionalKey(reliableReport),
  incidents: Schema.Array(recordedIncident).check(
    Schema.isMaxLength(maxIncidents),
  ),
});
type Journal = typeof journalSchema.Type;

const openEpisode = (episode: typeof recordedIncident.Type, latest: Report) =>
  !episode.incident.recovered && sameTarget(episode.incident.first, latest);

function record(
  latest: Report,
  previous: Journal | undefined,
  actor: Actor,
): Journal {
  const retained = previous?.incidents ?? [];
  const [prior, ...history] = retained;
  const lastReliable =
    latest.result.kind === "unreachable" ? previous?.lastReliable : latest;
  const journal = {
    latest,
    ...(lastReliable ? { lastReliable } : {}),
  };
  if (interpret(latest) === "matched")
    return {
      ...journal,
      incidents: retained.map((episode) =>
        openEpisode(episode, latest)
          ? { ...episode, incident: { ...episode.incident, recovered: latest } }
          : episode,
      ),
    };
  if (
    prior &&
    openEpisode(prior, latest) &&
    prior.participants.every(actor.canObserve)
  ) {
    const participants = [...new Set([...prior.participants, latest.verifier])];
    return {
      ...journal,
      incidents:
        participants.length > maxParticipants
          ? retained
          : [
              {
                incident: {
                  ...prior.incident,
                  latest,
                  count: prior.incident.count + 1,
                },
                participants,
              },
              ...history,
            ],
    };
  }
  return {
    ...journal,
    incidents: [
      {
        incident: { id: incidentKey(latest), first: latest, latest, count: 1 },
        participants: [latest.verifier],
      },
      ...retained.slice(0, maxIncidents - 1),
    ],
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
    "ask-verifier",
    "check-release-status",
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
      canReport,
      status,
      nextAction,
      lastReliable,
      incidents,
    } = view;
    const expected = verdict(reason, canReport);
    if (expected.status !== status || expected.nextAction !== nextAction)
      return false;
    if (current === null)
      return (
        generation === 0 &&
        !report &&
        !canReport &&
        !lastReliable &&
        incidents.length === 0 &&
        reason === "not-deployed"
      );
    if (
      generation === 0 ||
      !historyMatches(view, view.lastReliable, view.incidents)
    )
      return false;
    if (!report)
      return (
        reason === "missing" || reason === "expired" || reason === "revoked"
      );
    return sameTarget(view, report) && reason === interpret(report);
  }),
);

function historyMatches(
  snapshot: TargetSnapshot,
  lastReliable: Report | undefined,
  incidents: typeof ObservationView.Type.incidents,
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
    !historyMatches(
      latest,
      lastReliable,
      incidents.map(({ incident }) => incident),
    ) ||
    (lastReliable && !scoped(lastReliable)) ||
    !incidents.every(({ incident }) => scoped(incident.first))
  )
    return unavailable();
  return undefined;
}
type JournalAddress = { readonly store: Store; readonly key: string };

const load = Effect.fn("observation.load")(function* ({
  store,
  key,
}: JournalAddress) {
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
  { store, key }: JournalAddress,
  actor: Actor,
  previous: Effect.Success<ReturnType<typeof load>>,
  input: typeof ObservationInput.Type,
  validateRelease: Effect.Effect<typeof State.Type, Response>,
) {
  const time = receivedAt.make((yield* DateTime.now).epochMilliseconds);
  const committed = previous?.journal;
  if (
    !fresh(input.measuredAt, time) ||
    (committed &&
      sameTarget(committed.latest, input) &&
      input.measuredAt <= committed.latest.measuredAt)
  )
    return yield* Effect.fail(conflict());
  const report = { ...input, receivedAt: time, verifier: actor.principal };
  const journal = record(report, committed, actor);
  const value = yield* Schema.encodeEffect(stored)(journal).pipe(
    Effect.mapError(unavailable),
  );
  if (new TextEncoder().encode(value).byteLength > maxJournalBytes)
    return yield* Effect.fail(unavailable());
  // Accept evidence for this generation immediately before the single R2 write.
  yield* validateRelease;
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
    incidents: (journal?.incidents ?? []).flatMap(
      ({ incident, participants }) => {
        const { first, latest, recovered } = incident;
        return participants.every(actor.canObserve) &&
          trusted(first) &&
          trusted(latest) &&
          (!recovered || trusted(recovered))
          ? [incident]
          : [];
      },
    ),
  };
}

export function currentMeasurement(report: Report, now: DateTime.Utc) {
  return (
    report.receivedAt <= now.epochMilliseconds &&
    now.epochMilliseconds - report.measuredAt < lifetime
  );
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
  if (!currentMeasurement(report, now)) return { reason: "expired" } as const;
  return { reason: interpret(report), report } as const;
}

// Optional per-registration isolation. Existing gateway callers keep the
// original namespace and target hashes, including all retained history.
export const ObservationRegistration = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ObservationRegistration"));
// Observations are short-lived reports from an independent verifier. They
// neither change release state nor authorise a promotion or automatic recovery.
export function observation(
  store: Store,
  actor: Actor,
  readState: () => Effect.Effect<typeof State.Type, Response>,
  registration?: typeof ObservationRegistration.Type,
) {
  const suffix =
    registration === undefined ? [] : ["registration", registration];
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
      ...suffix,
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
    };
    if (input && !sameTarget(snapshot, input))
      return yield* Effect.fail(conflict());
    if (!current)
      return {
        ...snapshot,
        ...verdict("not-deployed", false),
        reason: "not-deployed",
        canReport: false,
        incidents: [],
      };
    const address = {
      store,
      key: "observation-journals/" + hash(namespace.join("\0")),
    };
    const previous = yield* load(address);
    const invalid = journalConflict(snapshot, targetFor, previous?.journal);
    if (invalid) return yield* Effect.fail(invalid);
    const confirmRelease = Effect.suspend(readState).pipe(
      Effect.filterOrFail((state) => matches(snapshot, state), conflict),
    );
    const journal = input
      ? yield* save(address, actor, previous, input, confirmRelease)
      : previous?.journal;
    const observed = yield* input
      ? readState().pipe(Effect.mapError(unavailable))
      : confirmRelease;
    // The sample is already committed. Reload the current view if cutover
    // won the race, and treat an unconfirmed reply as unavailable.
    if (!matches(snapshot, observed))
      return yield* run().pipe(Effect.mapError(unavailable));
    const now = yield* DateTime.now;
    const evidence = visible(actor, snapshot, journal?.latest, now);
    return {
      ...snapshot,
      canReport: permitted,
      ...history(actor, journal, now),
      ...evidence,
      ...verdict(evidence.reason, permitted),
    };
  });
  return {
    get: (_input: typeof ObservationQuery.Type) => run(),
    report: (input: typeof ObservationInput.Type) => run(input),
  };
}
