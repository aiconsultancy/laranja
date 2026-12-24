import { DateTime, Effect, Schema } from "effect";

import { Generation, Principal, State, Ticket } from "../release/index.ts";
import type { verifier } from "./access.ts";
import { hash } from "./import-site.ts";
import { Origin } from "./release-origin.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const lifetime = 60_000;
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
  "http-failure": { status: "failed", nextAction: "check-route" },
  "wrong-bytes": { status: "mismatch", nextAction: "check-release" },
  unreachable: { status: "unknown", nextAction: "check-route" },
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

function sameTarget(
  snapshot: Pick<typeof ObservationInput.Type, "target" | "generation"> &
    Pick<typeof State.Type, "current">,
  input: typeof ObservationInput.Type,
) {
  return matches(snapshot, input) && snapshot.target === input.target;
}

export const ObservationView = Schema.Struct({
  origin: Origin,
  target,
  generation: Generation,
  current: State.fields.current,
  canReport: Schema.Boolean,
  status: Schema.Literals(["healthy", "failed", "mismatch", "unknown"]),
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
}).check(
  Schema.makeFilter((view) => {
    const { report, reason, current, generation, status, nextAction } = view;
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
        reason === "not-deployed"
      );
    if (generation === 0) return false;
    if (!report)
      return (
        reason === "missing" || reason === "expired" || reason === "revoked"
      );
    return sameTarget(view, report) && reason === interpret(report);
  }),
);

const reject = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const unavailable = () => reject(503);
const conflict = () => reject(409);
const stored = Schema.fromJsonString(reportSchema);
const load = Effect.fn("observation.load")(function* (
  store: Store,
  key: string,
) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  if (!item) return;
  if (item.size > 4096) return yield* Effect.fail(unavailable());
  const raw = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: unavailable,
  });
  const report = yield* Schema.decodeEffect(stored)(raw, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(unavailable));
  return { report, etag: item.etag };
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
    (previous && input.measuredAt <= previous.report.measuredAt)
  )
    return yield* Effect.fail(conflict());
  const report = { ...input, receivedAt: time, verifier: actor.principal };
  const value = yield* Schema.encodeEffect(stored)(report).pipe(
    Effect.mapError(unavailable),
  );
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
  return report;
});

function visible(actor: Actor, report: Report | undefined, now: DateTime.Utc) {
  if (!report) return { reason: "missing" } as const;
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
    const id = target.make(
      hash(
        [
          actor.issuer,
          actor.audience,
          scope.organizationId,
          scope.projectId,
          "production",
          origin,
          generation,
          current,
        ].join("\0"),
      ),
    );
    const snapshot = {
      target: id,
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
      };
    const key = "observations/" + id;
    const previous = yield* load(store, key);
    if (previous && !sameTarget(snapshot, previous.report))
      return yield* Effect.fail(unavailable());
    const report = input
      ? yield* save(store, key, actor, previous, input)
      : previous?.report;
    // A racing release may leave a report under the previous target. Never
    // show it as proof for the new generation, even after rollback to its bytes.
    if (!matches(snapshot, yield* readState()))
      return yield* Effect.fail(conflict());
    const evidence = visible(actor, report, yield* DateTime.now);
    return { ...snapshot, ...evidence, ...verdicts[evidence.reason] };
  });
  return {
    get: (_input: typeof ObservationQuery.Type) => run(),
    report: (input: typeof ObservationInput.Type) => run(input),
  };
}
