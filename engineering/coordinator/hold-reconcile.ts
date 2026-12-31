import { Effect, Option, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import {
  deploymentHistory,
  reconciledRollback,
  SwitchReceipt,
} from "../../src/hosts/gateway-update-history.ts";
import { hash } from "../../src/hosts/import-site.ts";
import {
  current,
  Deployment,
  Update,
} from "../../src/hosts/platform-receipts.ts";
import {
  ProbeReport,
  projectLockoutIncident,
} from "../../tools/lockout-incident.ts";
import {
  OwnerAfter,
  OwnerObservation,
  OwnerTarget,
} from "../../tools/owner-probe-contract.ts";
import { deny, observationWindowMs, type Session } from "./authority.ts";
import { Environment } from "./environment.ts";
import {
  DispatchReceipt,
  decisionKey,
  dispatchKey,
  GatewayDecision,
  GatewayReservation,
  GatewaySelection,
  RecoveryStatus,
  reconciliationKey as key,
  type HoldRecord,
  Order,
} from "./hold-contract.ts";
import { Authority } from "./journal.ts";
import { grant } from "./permissions.ts";
import { validApplied } from "./view.ts";

// The independent operator retains the original incident before the hold.
// Only a checked updater readback and independent probe supply the second
// record. The signed request must match both. Never store the plan in SQLite.
const Incident = Schema.Struct({
  target: OwnerTarget,
  promotion: SwitchReceipt,
  failure: ProbeReport,
});
export const RetainedIncident = Schema.Struct({
  ...Incident.fields,
  plan: Schema.NonEmptyString,
});
export const Confirmation = Schema.Struct({
  dispatch: DispatchReceipt,
  receipt: SwitchReceipt,
  // Keep the entire provider result. The ordinary updater needs just
  // the latest three rows, but a fourth would contradict this genesis.
  history: Schema.Struct({
    deployments: Schema.Tuple([
      Schema.Struct({
        ...Deployment.fields,
        strategy: Schema.Literal("percentage"),
        annotations: Schema.Struct({
          "workers/message": Schema.NonEmptyString,
        }),
      }),
      Schema.Struct({
        ...Deployment.fields,
        annotations: Schema.Struct({
          "workers/message": Schema.NonEmptyString,
        }),
      }),
      Deployment,
    ]),
  }),
  ownerAfter: OwnerAfter,
  identity: OwnerObservation,
  probe: ProbeReport,
});
export const Reconcile = Schema.Struct({
  action: Schema.Literal("ReconcileGatewayRollback"),
  incident: Incident,
  confirmation: Confirmation,
});
export const Reconciled = Schema.Struct({
  command: Reconcile,
  gateway: GatewaySelection,
  authority: Authority,
  appliedAt: Timestamp,
  recordedAt: Timestamp,
});
const strict = { onExcessProperty: "error" } as const;
export const canonicalControl = Effect.fnUntraced(function* <
  S extends Schema.Codec<unknown, unknown>,
>(schema: S, bytes: Uint8Array) {
  const codec = Schema.fromJsonString(schema);
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => deny(),
  });
  const value = yield* Schema.decodeEffect(codec)(text, strict).pipe(
    Effect.mapError(() => deny()),
  );
  const canonical = yield* Schema.encodeEffect(codec)(value).pipe(
    Effect.mapError(() => deny()),
  );
  if (canonical !== text) return yield* Effect.fail(deny());
  return value;
});
// The same incident must exist before consent, at dispatch, and on every
// reconciliation attempt. A matching recovery alone cannot select an owner.
export const verifyIncident = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  { order, recordedAt }: typeof HoldRecord.Type,
  issuer: Session["rules"]["policy"]["issuer"],
) {
  const retained = yield* canonicalControl(RetainedIncident, bytes);
  const { target, failure, promotion, plan } = retained;
  if (
    hash(bytes) !== order.incidentEvidence ||
    target.issuer !== issuer ||
    failure.checks.publicHttp.verdict !== "pass" ||
    failure.checks.protectedRoute.verdict !== "pass" ||
    failure.checks.ownerSignIn.reason !== "gateway-denied" ||
    failure.ownerAfter === null ||
    Date.parse(failure.observedAt) > recordedAt
  )
    return yield* Effect.fail(deny(409));
  const projection = yield* projectLockoutIncident({
    target,
    promotion,
    failure,
    deployment: order.deployment,
    approval: order.approval,
    planBytes: new TextEncoder().encode(plan),
  });
  if (projection.incident !== "confirmed") return yield* Effect.fail(deny(409));
  return retained;
});
export const verifyConfirmation = Effect.fnUntraced(function* (
  { plan, ...incident }: typeof RetainedIncident.Type,
  recovered: Uint8Array,
  order: typeof Order.Type,
) {
  const confirmation = yield* canonicalControl(Confirmation, recovered);
  const { target } = incident;
  const { dispatch, identity, receipt, ownerAfter, probe } = confirmation;
  const update = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    plan,
    strict,
  ).pipe(Effect.mapError(() => deny()));
  const projection = yield* projectLockoutIncident({
    ...incident,
    deployment: order.deployment,
    approval: order.approval,
    planBytes: new TextEncoder().encode(plan),
    recovery: { receipt, ownerAfter, probe },
  });
  const history = yield* deploymentHistory(confirmation.history).pipe(
    Effect.mapError(() => deny(409)),
  );
  if (
    projection.incident !== "confirmed" ||
    projection.recovery.status !== "verified" ||
    reconciledRollback(history, update, order.approval, order.deployment) !==
      receipt.deployment ||
    ownerAfter < dispatch.recordedAt ||
    identity.kind !== "identity" ||
    !identity.read ||
    identity.origin !== target.origin ||
    identity.principal !== target.owner ||
    identity.servedVersion !== receipt.version ||
    identity.observedAt <= ownerAfter ||
    identity.observedAt > Date.parse(probe.observedAt)
  )
    return yield* Effect.fail(deny(409));
  const command = Reconcile.make({
    action: "ReconcileGatewayRollback",
    incident,
    confirmation,
  });
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Reconcile))(
    command,
  ).pipe(Effect.mapError(() => deny()));
  return { command, body: new TextEncoder().encode(body) };
});

const sameDecision = Schema.toEquivalence(GatewayDecision);
const sameDispatch = Schema.toEquivalence(DispatchReceipt);
const sameCommand = Schema.toEquivalence(Reconcile);
const stored = Schema.decodeUnknownOption(Reconciled, strict);
export const heldApplicationTime = "recovery:gateway-applied-at";
// An explicit null is an emergency stop without timing evidence. It
// permits independent restoration but cannot prove reconciliation. A
// contradictory or damaged checkpoint cannot support either operation.
export function applicationCheckpoint(
  kv: { get(key: string): unknown },
  hold: typeof HoldRecord.Type,
  failure: typeof ProbeReport.Type,
) {
  const state = readState(kv.get("state"));
  const { target } = hold.order;
  if (
    Option.isNone(state) ||
    state.value.staticScope !== target.scope ||
    (state.value._tag !== "idle" && state.value.scope !== target.scope) ||
    !validApplied(kv, state.value, target) ||
    failure.ownerAfter === null
  )
    return undefined;
  const live = kv.get("appliedAt");
  if (
    Schema.is(Timestamp)(live) &&
    (live > hold.recordedAt || live > failure.ownerAfter)
  )
    return undefined;
  const saved = kv.get(heldApplicationTime);
  if (saved === null) return null;
  return Schema.is(Timestamp)(saved) && saved === live ? saved : undefined;
}
const readState = Schema.decodeUnknownOption(
  Environment.definition.state,
  strict,
);

// Match the signed observation window, starting at independent provider
// confirmation. The owner's response and probe must both follow it.
export const freshConfirmation = (
  { probe, ownerAfter }: typeof Confirmation.Type,
  now: number,
) =>
  Schema.is(Timestamp)(now) &&
  ownerAfter < Date.parse(probe.observedAt) &&
  Date.parse(probe.observedAt) <= now &&
  now - ownerAfter <= observationWindowMs;

// Selection is historical evidence for the reserved generation. It cannot
// grant another switch. All three deployment identities must still agree.
function restoredGateway(
  command: typeof Reconcile.Type,
  gateway: typeof GatewayReservation.Type,
) {
  const { dispatch, receipt, history } = command.confirmation;
  const [active, parent, predecessor] = history.deployments;
  const { promotion } = command.incident;
  if (
    !Schema.toEquivalence(GatewayReservation)(gateway, dispatch.gateway) ||
    !dispatch.decision.hold.order.gatewayEvidence ||
    !dispatch.decision.hold.order.incidentEvidence ||
    gateway.retained.generation !== 0 ||
    gateway.retained.deployment !== predecessor.id ||
    gateway.retained.version !== current(predecessor) ||
    gateway.base.generation !== gateway.retained.generation + 1 ||
    gateway.generation !== gateway.base.generation + 1 ||
    gateway.base.deployment !== promotion.deployment ||
    gateway.base.version !== promotion.version ||
    gateway.retained.version !== receipt.version ||
    receipt.deployment !== active.id ||
    receipt.version !== current(active) ||
    parent.id !== promotion.deployment ||
    current(parent) !== promotion.version ||
    receipt.deployment === predecessor.id ||
    receipt.deployment === parent.id
  )
    return;
  return GatewaySelection.make({
    generation: gateway.generation,
    deployment: receipt.deployment,
    version: receipt.version,
  });
}

type RecoverySession = Pick<Session, "rules" | "authority"> & {
  readonly gateway: typeof GatewayReservation.Type;
};
type Reader = { get(key: string): unknown };

// Run only under the hold handler's transaction after it rechecks the
// operator, staged records, active writer, release, approval and hold.
function checkRecovery(
  kv: Reader,
  command: typeof Reconcile.Type,
  { rules, authority, gateway }: RecoverySession,
  now: number,
) {
  const { dispatch } = command.confirmation;
  const selection = restoredGateway(command, gateway);
  const decision = dispatch.decision;
  const approved = Schema.decodeUnknownOption(
    GatewayDecision,
    strict,
  )(kv.get(decisionKey));
  const { approver, hold } = decision;
  const appliedAt = applicationCheckpoint(kv, hold, command.incident.failure);
  const { operator, policyVersion, target } = hold.order;
  const saved = Schema.decodeUnknownOption(
    DispatchReceipt,
    strict,
  )(kv.get(dispatchKey));
  if (
    Option.isNone(saved) ||
    !sameDispatch(saved.value, dispatch) ||
    !selection ||
    Option.isNone(approved) ||
    !sameDecision(approved.value, decision) ||
    command.incident.target.issuer !== rules.policy.issuer ||
    appliedAt === null ||
    appliedAt === undefined ||
    !freshConfirmation(command.confirmation, now) ||
    approver === operator ||
    decision.recordedAt < hold.recordedAt ||
    dispatch.recordedAt < decision.recordedAt ||
    dispatch.recordedAt >= dispatch.expires ||
    now >= dispatch.expires ||
    [authority, decision.authority, dispatch.authority].some(
      (a) =>
        a.delegation || a.policyVersion !== policyVersion || a.expires <= now,
    ) ||
    !grant(rules, approver, "GatewayRecovery", target, now)
  )
    return deny(409);

  const raw = kv.get(key);
  const previous = stored(raw);
  if (raw !== undefined) {
    if (
      Option.isNone(previous) ||
      !sameCommand(previous.value.command, command) ||
      !Schema.toEquivalence(GatewaySelection)(
        previous.value.gateway,
        selection,
      ) ||
      previous.value.appliedAt !== appliedAt ||
      !freshConfirmation(command.confirmation, previous.value.recordedAt) ||
      previous.value.recordedAt > now ||
      previous.value.authority.policyVersion !== policyVersion ||
      previous.value.authority.delegation ||
      previous.value.authority.expires <= previous.value.recordedAt
    )
      return deny(409);
    return { status: "replay", record: previous.value } as const;
  }
  return { status: "new", appliedAt, selection } as const;
}

// Read only from the same signed, isolated hold handler. No first write,
// even when all of the operator's staged evidence is ready to reconcile.
export function recoveryStatus(
  kv: Reader,
  command: typeof Reconcile.Type,
  session: RecoverySession,
  now: number,
) {
  const checked = checkRecovery(kv, command, session, now);
  if (checked instanceof Response) return checked;
  if (checked.status !== "replay") return deny(409);
  const { record } = checked;
  const { decision, gateway } = record.command.confirmation.dispatch;
  const { target, incidentEvidence } = decision.hold.order;
  if (!incidentEvidence) return deny(409);
  return Response.json(
    RecoveryStatus.make({
      target,
      incidentEvidence,
      recordedAt: record.recordedAt,
      gateway: {
        installed: gateway.retained,
        promoted: gateway.base,
        restored: record.gateway,
      },
      writes: "held",
      next: "independent-review",
    }),
    { headers: { "Cache-Control": "no-store" } },
  );
}

export function recordRecovery(
  kv: Reader & { put(key: string, value: typeof Reconciled.Type): void },
  command: typeof Reconcile.Type,
  session: RecoverySession,
  now: number,
) {
  const checked = checkRecovery(kv, command, session, now);
  if (checked instanceof Response) return checked;
  if (checked.status === "replay")
    return Response.json(checked, { headers: { "Cache-Control": "no-store" } });
  const record = Reconciled.make({
    command,
    gateway: checked.selection,
    authority: session.authority,
    appliedAt: checked.appliedAt,
    recordedAt: Timestamp.make(now),
  });
  kv.put(key, record);
  const confirmed = stored(kv.get(key));
  if (
    Option.isNone(confirmed) ||
    !Schema.toEquivalence(Reconciled)(record, confirmed.value)
  )
    // Abort the SQLite transaction before returning 503. An unusable
    // confirmation must not occupy the only slot on an identical retry.
    throw new Error("Unconfirmed recovery record");
  return Response.json(
    { status: "recorded", record },
    { headers: { "Cache-Control": "no-store" } },
  );
}
