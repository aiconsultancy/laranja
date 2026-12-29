import { Effect, Option, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import {
  reconciledRollback,
  SwitchReceipt,
} from "../../src/hosts/gateway-update-history.ts";
import { Deployment, Update } from "../../src/hosts/platform-receipts.ts";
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
  history: Schema.Struct({
    active: Deployment,
    message: Schema.NonEmptyString,
    parent: Deployment,
    parentMessage: Schema.NonEmptyString,
    predecessor: Deployment,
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
export const verifyConfirmation = Effect.fnUntraced(function* (
  original: Uint8Array,
  recovered: Uint8Array,
  order: typeof Order.Type,
) {
  const { plan, ...incident } = yield* canonicalControl(
    RetainedIncident,
    original,
  );
  const confirmation = yield* canonicalControl(Confirmation, recovered);
  const { target, failure } = incident;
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
  if (
    projection.incident !== "confirmed" ||
    projection.recovery.status !== "verified" ||
    reconciledRollback(
      confirmation.history,
      update,
      order.approval,
      order.deployment,
    ) !== receipt.deployment ||
    failure.checks.publicHttp.verdict !== "pass" ||
    failure.checks.protectedRoute.verdict !== "pass" ||
    failure.checks.ownerSignIn.reason !== "gateway-denied" ||
    failure.ownerAfter === null ||
    Date.parse(failure.observedAt) > dispatch.decision.hold.recordedAt ||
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
const key = "recovery:gateway-reconciliation";
export const heldApplicationTime = "recovery:gateway-applied-at";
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

// Run only under the hold handler's transaction after it rechecks the
// operator, staged records, active writer, release, approval and hold.
export function recordRecovery(
  kv: {
    get(key: string): unknown;
    put(key: string, value: typeof Reconciled.Type): void;
  },
  command: typeof Reconcile.Type,
  { rules, authority }: Pick<Session, "rules" | "authority">,
  now: number,
) {
  const { dispatch } = command.confirmation;
  const appliedAt = kv.get("appliedAt");
  const state = readState(kv.get("state"));
  const decision = dispatch.decision;
  const approved = Schema.decodeUnknownOption(
    GatewayDecision,
    strict,
  )(kv.get(decisionKey));
  const { approver, hold } = decision;
  const { operator, policyVersion, target } = hold.order;
  const saved = Schema.decodeUnknownOption(
    DispatchReceipt,
    strict,
  )(kv.get(dispatchKey));
  if (
    Option.isNone(saved) ||
    !sameDispatch(saved.value, dispatch) ||
    Option.isNone(approved) ||
    !sameDecision(approved.value, decision) ||
    command.incident.target.issuer !== rules.policy.issuer ||
    !Schema.is(Timestamp)(appliedAt) ||
    appliedAt !== kv.get(heldApplicationTime) ||
    appliedAt > hold.recordedAt ||
    Option.isNone(state) ||
    state.value.staticScope !== target.scope ||
    (state.value._tag !== "idle" && state.value.scope !== target.scope) ||
    !validApplied(kv, state.value, target) ||
    command.incident.failure.ownerAfter === null ||
    appliedAt > command.incident.failure.ownerAfter ||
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
    !grant(rules, approver, "Rollback", target, now)
  )
    return deny(409);

  const raw = kv.get(key);
  const previous = stored(raw);
  if (raw !== undefined) {
    if (
      Option.isNone(previous) ||
      !sameCommand(previous.value.command, command) ||
      previous.value.appliedAt !== appliedAt ||
      !freshConfirmation(command.confirmation, previous.value.recordedAt) ||
      previous.value.recordedAt > now ||
      previous.value.authority.policyVersion !== policyVersion ||
      previous.value.authority.delegation ||
      previous.value.authority.expires <= previous.value.recordedAt
    )
      return deny(409);
    return Response.json(
      { status: "replay", record: previous.value },
      { headers: { "Cache-Control": "no-store" } },
    );
  }
  const record = Reconciled.make({
    command,
    authority,
    appliedAt,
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
