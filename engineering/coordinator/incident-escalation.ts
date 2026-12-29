import { Effect, Option, Schema } from "effect";

import { grantsFor, Principal, type verifier } from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  Environment,
  inFlight,
  isRollback,
  type Scope,
} from "./environment.ts";
import {
  decisionKey,
  dispatchKey,
  Consent,
  HoldRecord,
  Order,
} from "./hold-contract.ts";
import { recoveryHoldKey } from "./host.ts";
import { IncidentId, Subject, type Storage } from "./incident-journal.ts";
import { Inbox, withNotice } from "./incident-notice.ts";
import { started } from "./journal.ts";
import { Expiry, grant } from "./permissions.ts";
import { validApplied } from "./view.ts";

// The trusted operator retains this nomination with the original pending
// consent. A missed deadline cannot create or change an approval request.
const Nomination = Schema.Struct({
  incident: IncidentId,
  primary: Consent,
  requestedAt: Timestamp,
  due: Expiry,
  backup: Principal,
  team: Inbox.fields.team,
  until: Expiry,
});
const controlText = Schema.String.check(
  Schema.isMaxLength(65536),
  Schema.makeFilter((text) => new TextEncoder().encode(text).length <= 65536),
);
export const Escalation = Schema.Struct({
  nomination: Nomination,
  inbox: Inbox,
  policyVersion: Order.fields.policyVersion,
  order: controlText,
  consent: controlText,
  stagedAt: Timestamp,
});
type Escalation = typeof Escalation.Type;

export const ApprovalReminder = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
    Schema.brand("ApprovalReminderId"),
  ),
  kind: Schema.Literal("approval-overdue"),
  incident: IncidentId,
  ...Subject.fields,
  until: Expiry,
});

const strict = { onExcessProperty: "error" } as const;
const decode = Schema.decodeUnknownOption(Escalation, strict);
const same = Schema.toEquivalence(Escalation);
const readHold = Schema.decodeUnknownOption(HoldRecord, strict);
const sameHold = Schema.toEquivalence(HoldRecord);
const readState = Schema.decodeUnknownOption(
  Environment.definition.state,
  strict,
);
const readTarget = Schema.decodeUnknownOption(Target, strict);
const sameTarget = Schema.toEquivalence(Target);
const orderText = Schema.encodeEffect(Schema.fromJsonString(Order));
const consentText = Schema.encodeEffect(Schema.fromJsonString(Consent));

// A reminder requires the current applied generation. The serving view
// checks the in-flight target or the settled pointer, including a failed
// observation that retained the last verified release.
function appliedExecution(kv: Storage["kv"], target: typeof Target.Type) {
  const state = readState(kv.get("state"));
  const applied = readTarget(kv.get("applied"));
  return (
    Option.isSome(state) &&
    Option.isSome(applied) &&
    sameTarget(applied.value, target) &&
    state.value.staticScope === target.scope &&
    state.value.generation === target.generation &&
    (state.value._tag === "idle" || state.value.scope === target.scope) &&
    (!inFlight(state.value) ||
      (state.value._tag === "recovering") === isRollback(target.plan)) &&
    validApplied(kv, state.value, target) &&
    kv.get("dispatch") === true &&
    kv.get("pending") === undefined &&
    started(kv, target)
  );
}

function pending({ kv }: Storage, snapshot: Escalation) {
  const { nomination, inbox, policyVersion } = snapshot;
  const { primary, incident, team, backup } = nomination;
  const { hold } = primary;
  const { target, appliedAt } = inbox.registration;
  const saved = readHold(kv.get(recoveryHoldKey));
  return (
    Option.isSome(saved) &&
    sameHold(saved.value, hold) &&
    appliedExecution(kv, target) &&
    kv.get("appliedAt") === appliedAt &&
    kv.get(decisionKey) === undefined &&
    kv.get(dispatchKey) === undefined &&
    sameTarget(hold.order.target, target) &&
    appliedAt <= hold.recordedAt &&
    hold.actor === hold.order.operator &&
    !hold.authority.delegation &&
    hold.authority.policyVersion === policyVersion &&
    hold.order.policyVersion === policyVersion &&
    incident === inbox.id &&
    team === inbox.team &&
    backup === inbox.recipient
  );
}

function eligible(
  snapshot: Escalation,
  firstAt: typeof Timestamp.Type,
  now: typeof Timestamp.Type,
) {
  const { nomination, inbox, stagedAt } = snapshot;
  const { primary, requestedAt, due, backup, team, until } = nomination;
  const { hold, approver } = primary;
  const { operator, target } = hold.order;
  const { rules } = inbox.registration;
  return (
    hold.recordedAt <= requestedAt &&
    firstAt <= requestedAt &&
    requestedAt < due &&
    due <= stagedAt &&
    stagedAt <= now &&
    now < until &&
    until <= hold.order.expires &&
    until <= hold.authority.expires &&
    operator !== approver &&
    backup !== operator &&
    backup !== approver &&
    grant(rules, approver, "Rollback", target, now) &&
    grant(rules, operator, "Rollback", target, now) &&
    grant(rules, backup, "Rollback", target, now) &&
    grantsFor(rules.policy, backup).some(
      (row) => row.team === team && row.production === "Admin",
    )
  );
}

// Signed private pull. Resolve the host's immutable schedule and current
// controls again inside the same transaction as the authenticated notice.
export const missedApproval = Effect.fn("incident.missedApproval")(function* (
  storage: Storage,
  owner: typeof Scope.Type,
  current: () => unknown,
  verify: ReturnType<typeof verifier>,
  request: Request,
) {
  const initial = yield* Effect.try({
    try: () => decode(current()),
    catch: () => deny(),
  });
  if (Option.isNone(initial)) return yield* Effect.fail(deny());
  const snapshot = initial.value;
  const { primary, backup } = snapshot.nomination;
  const order = yield* orderText(primary.hold.order).pipe(
    Effect.mapError(() => deny()),
  );
  const consent = yield* consentText({ ...primary, approver: backup }).pipe(
    Effect.mapError(() => deny()),
  );
  if (order !== snapshot.order || consent !== snapshot.consent)
    return yield* Effect.fail(deny());
  const resolve = () => {
    const latest = decode(current());
    if (
      Option.isSome(latest) &&
      same(snapshot, latest.value) &&
      pending(storage, snapshot)
    )
      return snapshot.inbox;
    return undefined;
  };
  return yield* withNotice(
    storage,
    owner,
    resolve,
    verify,
    request,
    (inbox, notice) => {
      // Separate from the ordinary incident acknowledgement. New observations
      // and repeated reads leave the same held consent in one destination slot.
      // The nomination, including its deadlines, is immutable for that slot.
      const { issuer, audience } = inbox.registration.rules.policy;
      const id = ApprovalReminder.fields.id.make(
        hash(
          [notice.id, issuer, audience, inbox.team, snapshot.consent].join(
            "\0",
          ),
        ),
      );
      return (now) => {
        if (!eligible(snapshot, notice.firstAt, now)) return;
        return ApprovalReminder.make({
          id,
          kind: "approval-overdue",
          incident: notice.id,
          scope: notice.scope,
          release: notice.release,
          until: snapshot.nomination.until,
        });
      };
    },
  );
});
