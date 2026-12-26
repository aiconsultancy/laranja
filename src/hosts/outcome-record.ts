import { DateTime, Effect, Schema } from "effect";

import { ChangeScope, OutcomeGoal } from "../preview-plan/index.ts";
import {
  OutcomeAssessment,
  OutcomeContext,
  OutcomeObservation,
  Principal,
  RecordedOutcomeAcceptance,
  assessOutcome,
  type State,
} from "../release/index.ts";
import type { verifier } from "./access.ts";
import { releasedProposal } from "./change-coordinator.ts";
import {
  type ProductionRelease,
  ReleaseServingTime,
} from "./environment-contract.ts";
import { hash } from "./import-site.ts";
import { readEvidence } from "./release-evidence.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const pin = OutcomeContext.fields.pin;
export const OutcomeRelease = Schema.Struct({
  changeId: pin.fields.changeId,
  release: pin.fields.release,
  generation: pin.fields.generation,
});
export const OutcomeMeasurement = Schema.Struct({
  ...OutcomeRelease.fields,
  observedAt: OutcomeObservation.fields.observedAt,
  valueBasisPoints: OutcomeGoal.fields.baselineBasisPoints,
});
export const OutcomeDecision = Schema.Struct({
  ...OutcomeMeasurement.fields,
  reason: RecordedOutcomeAcceptance.fields.acceptance.fields.reason,
});
export const MeasurementRecord = Schema.Struct({
  context: OutcomeContext,
  observation: OutcomeObservation,
  recordedBy: Principal,
  servingBy: ReleaseServingTime,
  recordedAt: OutcomeObservation.fields.observedAt,
});
export const OutcomeView = Schema.Struct({
  assessment: OutcomeAssessment,
  measurement: Schema.NullOr(MeasurementRecord),
  canRecord: Schema.Boolean,
  canAccept: Schema.Boolean,
});
type Release = typeof OutcomeRelease.Type;
type Measurement = typeof OutcomeMeasurement.Type;
type RecordedMeasurement = typeof MeasurementRecord.Type;
type Access = "read" | "record" | "accept";

export class OutcomeRecordError extends Schema.TaggedError<OutcomeRecordError>()(
  "OutcomeRecordError",
  {
    reason: Schema.Literals([
      "invalid",
      "denied",
      "missing",
      "conflict",
      "unproven-window",
      "unavailable",
    ]),
  },
) {}

const statuses = {
  invalid: 400,
  denied: 403,
  missing: 404,
  conflict: 409,
  "unproven-window": 409,
  unavailable: 503,
} satisfies Record<OutcomeRecordError["reason"], number>;

export const outcomeStatus = (error: OutcomeRecordError) =>
  statuses[error.reason];

export function outcomeScope(actor: Actor, action: Access) {
  if (
    !actor.allowed("read") ||
    !actor.allowed("status") ||
    (action === "record" && !actor.allowed("record")) ||
    (action === "accept" && !actor.canApproveChange(actor.principal))
  )
    return;
  return actor.changeScope;
}

const issue = (reason: OutcomeRecordError["reason"]) =>
  OutcomeRecordError.make({ reason });
const missing = () => issue("missing");
const conflict = () => issue("conflict");
const unavailable = () => issue("unavailable");
const invalid = () => issue("invalid");
const denied = () => issue("denied");
const authFailure = ({ status }: Response) =>
  status >= 500 ? unavailable() : denied();
const strict = { onExcessProperty: "error" } as const;
const maxRecordBytes = 8192;
const acceptanceCodec = Schema.fromJsonString(RecordedOutcomeAcceptance);
const measurementCodec = Schema.fromJsonString(MeasurementRecord);
const sameScope = Schema.toEquivalence(ChangeScope);
const decodeRelease = Schema.decodeUnknownEffect(OutcomeRelease, strict);
const decodeMeasurement = Schema.decodeUnknownEffect(
  OutcomeMeasurement,
  strict,
);
const decodeDecision = Schema.decodeUnknownEffect(OutcomeDecision, strict);
const sameRelease = (a: Release, b: Release) =>
  a.changeId === b.changeId &&
  a.release === b.release &&
  a.generation === b.generation;
const sameServingRelease = (a: typeof State.Type, b: typeof State.Type) =>
  a.generation === b.generation &&
  a.current === b.current &&
  a.currentEvidence === b.currentEvidence;
const matches = (record: RecordedMeasurement, input: Measurement) =>
  record.observation.observedAt === input.observedAt &&
  record.observation.valueBasisPoints === input.valueBasisPoints;

function path(actor: Actor, scope: typeof ChangeScope.Type, release: Release) {
  return (
    "outcomes/" +
    hash(
      [
        actor.issuer,
        actor.audience,
        scope.organizationId,
        scope.projectId,
        "production",
        release.changeId,
        release.release,
        release.generation,
      ].join("\0"),
    )
  );
}

const read = Effect.fn("outcome.load")(function* <A>(
  store: Store,
  key: string,
  codec: Schema.Codec<A, string>,
) {
  const item = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  if (!item) return null;
  if (item.size > maxRecordBytes) return yield* unavailable();
  const body = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: unavailable,
  });
  return yield* Schema.decodeEffect(
    codec,
    strict,
  )(body).pipe(Effect.mapError(unavailable));
});

const create = Effect.fn("outcome.create")(function* <A>(
  store: Store,
  key: string,
  codec: Schema.Codec<A, string>,
  value: A,
) {
  const body = yield* Schema.encodeEffect(codec)(value).pipe(
    Effect.mapError(invalid),
  );
  if (new TextEncoder().encode(body).length > maxRecordBytes)
    return yield* invalid();
  return yield* Effect.tryPromise({
    try: () => store.put(key, body, { onlyIf: { etagDoesNotMatch: "*" } }),
    catch: unavailable,
  });
});

// State comes from the same authoritative production read used by the project
// session. An unscoped legacy receipt or reused rollback proof cannot start an audit.
const currentContext = Effect.fn("outcome.currentContext")(function* (
  store: Store,
  actor: Actor,
  scope: typeof ChangeScope.Type,
  state: typeof State.Type,
  release: Release,
) {
  if (
    state.current !== release.release ||
    state.generation !== release.generation ||
    !state.currentEvidence
  )
    return yield* missing();
  const proof = yield* readEvidence(store, state.currentEvidence).pipe(
    Effect.mapError((e) =>
      e.reason === "evidence-missing" ? missing() : unavailable(),
    ),
  );
  const { receipt, selection } = proof;
  if (
    !selection ||
    receipt.changeId !== release.changeId ||
    receipt.artifactDigest !== release.release ||
    proof.generation + 1 !== release.generation
  )
    return yield* missing();
  const proposal = yield* releasedProposal(
    store,
    actor,
    receipt,
    selection.streamId,
  ).pipe(
    Effect.mapError((e) => (e.status === 404 ? missing() : unavailable())),
  );
  if (!proposal.outcomeGoal) return yield* missing();
  return OutcomeContext.make({
    ...proposal.outcomeGoal,
    owner: proposal.owner,
    pin: pin.make({
      changeId: release.changeId,
      release: release.release,
      generation: release.generation,
      scope,
      environmentId: pin.fields.environmentId.make("production"),
      proposalDigest: receipt.proposalDigest,
      version: receipt.version,
      revision: receipt.head,
    }),
  });
});

const locate = Effect.fn("outcome.locate")(function* (
  store: Store,
  actor: Actor,
  scope: typeof ChangeScope.Type,
  release: Release,
) {
  const key = path(actor, scope, release);
  const record = yield* read(store, key, measurementCodec);
  if (!record) return { key, record };
  if (
    !sameScope(record.context.pin.scope, scope) ||
    !sameRelease(record.context.pin, release) ||
    record.context.pin.environmentId !== "production" ||
    record.servingBy >= record.context.metric.window.start
  )
    return yield* unavailable();
  const assessment = yield* assessOutcome(
    record.context,
    record.observation,
    DateTime.makeUnsafe(record.recordedAt),
  ).pipe(Effect.mapError(unavailable));
  if (assessment.status === "pending" || assessment.status === "unknown")
    return yield* unavailable();
  return { key, record };
});

export function outcomeRecords(
  store: Store,
  initial: Actor,
  authenticate: Effect.Effect<Actor, Response>,
  production: () => Effect.Effect<ProductionRelease, Response>,
) {
  const access = Effect.fn("outcome.authorize")(function* (action: Access) {
    const actor = yield* authenticate.pipe(Effect.mapError(authFailure));
    const scope = outcomeScope(actor, action);
    if (
      !scope ||
      !initial.changeScope ||
      !sameScope(scope, initial.changeScope) ||
      actor.principal !== initial.principal ||
      actor.issuer !== initial.issuer ||
      actor.audience !== initial.audience
    )
      return yield* denied();
    return { actor, scope };
  });
  const releaseState = () =>
    production().pipe(
      Effect.mapError((e) =>
        e.status === 403 || e.status === 401
          ? denied()
          : e.status === 409
            ? conflict()
            : unavailable(),
      ),
    );
  const deliveryAccess = Effect.fn("outcome.deliveryAccess")(function* (
    action: Access,
  ) {
    const production = yield* releaseState();
    const { actor } = yield* access(action);
    return { production, actor };
  });
  return {
    get: Effect.fn("outcome.get")(function* (raw: unknown) {
      const { actor, scope } = yield* access("read");
      const release = yield* decodeRelease(raw).pipe(Effect.mapError(invalid));
      const current = yield* releaseState();
      const { record, key } = yield* locate(store, actor, scope, release);
      if (!record) {
        const context = yield* currentContext(
          store,
          actor,
          scope,
          current.state,
          release,
        );
        const { production: confirmed, actor: fresh } =
          yield* deliveryAccess("read");
        if (!sameServingRelease(current.state, confirmed.state))
          return yield* conflict();
        const timingProven =
          confirmed.servingBy !== undefined &&
          confirmed.servingBy < context.metric.window.start;
        const assessment: typeof OutcomeAssessment.Type = timingProven
          ? yield* assessOutcome(context, null, yield* DateTime.now).pipe(
              Effect.mapError(unavailable),
            )
          : { status: "unknown", context, observation: null };
        return OutcomeView.make({
          assessment,
          measurement: null,
          canRecord:
            timingProven &&
            assessment.status === "unknown" &&
            outcomeScope(fresh, "record") !== undefined,
          canAccept: false,
        });
      }
      const acceptance = yield* read(
        store,
        key + "/acceptance",
        acceptanceCodec,
      );
      if (acceptance && acceptance.acceptance.decidedAt < record.recordedAt)
        return yield* unavailable();
      const now = yield* DateTime.now;
      const assessment = yield* assessOutcome(
        record.context,
        record.observation,
        now,
        acceptance ?? undefined,
      ).pipe(Effect.mapError(unavailable));
      const { actor: fresh } = yield* deliveryAccess("read");
      return OutcomeView.make({
        assessment,
        measurement: record,
        canRecord: false,
        canAccept:
          assessment.status === "missed" &&
          assessment.acceptance === null &&
          now.epochMilliseconds >= record.recordedAt &&
          outcomeScope(fresh, "accept") !== undefined,
      });
    }),
    record: Effect.fn("outcome.record")(function* (raw: unknown) {
      const { actor, scope } = yield* access("record");
      const input = yield* decodeMeasurement(raw).pipe(
        Effect.mapError(invalid),
      );
      const before = yield* releaseState();
      const prior = yield* locate(store, actor, scope, input);
      const replay = Effect.fn("outcome.replayMeasurement")(function* (
        record: RecordedMeasurement | null,
      ) {
        yield* deliveryAccess("record");
        if (record?.recordedBy === actor.principal && matches(record, input))
          return record;
        return yield* conflict();
      });
      if (prior.record) return yield* replay(prior.record);
      const context = yield* currentContext(
        store,
        actor,
        scope,
        before.state,
        input,
      );
      const { servingBy } = before;
      if (servingBy === undefined || servingBy >= context.metric.window.start)
        return yield* issue("unproven-window");
      const now = yield* DateTime.now;
      const observation = OutcomeObservation.make({
        pin: context.pin,
        metric: context.metric,
        owner: context.owner,
        observedAt: input.observedAt,
        valueBasisPoints: input.valueBasisPoints,
      });
      const assessment = yield* assessOutcome(context, observation, now).pipe(
        Effect.mapError(invalid),
      );
      if (assessment.status === "pending" || assessment.status === "unknown")
        return yield* invalid();
      const record = MeasurementRecord.make({
        context,
        observation,
        recordedBy: actor.principal,
        servingBy,
        recordedAt: MeasurementRecord.fields.recordedAt.make(
          now.epochMilliseconds,
        ),
      });
      yield* access("record");
      const after = yield* releaseState();
      if (
        sameServingRelease(after.state, before.state) &&
        after.servingBy === servingBy &&
        (yield* create(store, prior.key, measurementCodec, record))
      )
        return record;
      return yield* replay((yield* locate(store, actor, scope, input)).record);
    }),
    accept: Effect.fn("outcome.accept")(function* (raw: unknown) {
      const { actor, scope } = yield* access("accept");
      const input = yield* decodeDecision(raw).pipe(Effect.mapError(invalid));
      yield* releaseState();
      const { record, key } = yield* locate(store, actor, scope, input);
      if (!record) return yield* missing();
      if (!matches(record, input)) return yield* conflict();
      const { context, observation } = record;
      const now = yield* DateTime.now;
      const acceptance = RecordedOutcomeAcceptance.make({
        context,
        observation,
        acceptance: {
          actor: actor.principal,
          reason: input.reason,
          decidedAt: MeasurementRecord.fields.recordedAt.make(
            now.epochMilliseconds,
          ),
        },
      });
      if (acceptance.acceptance.decidedAt < record.recordedAt)
        return yield* unavailable();
      yield* assessOutcome(context, observation, now, acceptance).pipe(
        Effect.mapError(invalid),
      );
      yield* access("accept");
      yield* releaseState();
      const target = key + "/acceptance";
      if (yield* create(store, target, acceptanceCodec, acceptance))
        return acceptance;
      const prior = yield* read(store, target, acceptanceCodec);
      yield* deliveryAccess("accept");
      if (
        !prior ||
        prior.acceptance.actor !== actor.principal ||
        prior.acceptance.reason !== input.reason
      )
        return yield* conflict();
      if (prior.acceptance.decidedAt < record.recordedAt)
        return yield* unavailable();
      yield* assessOutcome(
        context,
        observation,
        yield* DateTime.now,
        prior,
      ).pipe(Effect.mapError(unavailable));
      return prior;
    }),
  };
}
