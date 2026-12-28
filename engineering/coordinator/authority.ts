import type { R2Bucket, SyncKvStorage } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { changeAuthority } from "../../src/hosts/access.ts";
import { Principal } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Change } from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import {
  Authority,
  JournalEntry,
  journalKey,
  rollbackRecovery,
} from "./journal.ts";
import { Delegation, Rules, active, grant } from "./permissions.ts";
import { verifyCandidate, verifyRetained } from "./proof.ts";

export const Intent = Schema.Struct({
  action: Schema.Literals([
    "Request",
    "Rollback",
    "Approve",
    "Start",
    "Cancel",
    "Deliver",
    "Observe",
  ]),
  target: Target,
});
type Intent = typeof Intent.Type;
export const deny = (status = 403) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const refused = () => deny();
const sameTarget = Schema.toEquivalence(Target);
const sameDelegation = Schema.toEquivalence(Schema.UndefinedOr(Delegation));
const policyKey = (target: typeof Target.Type) => target.scope + "/rules";

export const controlRecord = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  key: string,
) {
  const item = yield* Effect.tryPromise({
    try: () => bucket.get(key),
    catch: refused,
  });
  if (!item || item.size > 65536) return yield* Effect.fail(deny());
  const text = yield* Effect.tryPromise({
    try: () => item.text(),
    catch: refused,
  });
  return { text, version: item.version };
});

export const authorize = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  request: Request,
  intent: Intent,
  verify?: Parameters<typeof authenticatedActor>[2],
) {
  const { action, target } = intent;
  const policy = yield* controlRecord(bucket, policyKey(target));
  const rules = yield* Schema.decodeEffect(Schema.fromJsonString(Rules))(
    policy.text,
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(refused));
  const caller = yield* authenticatedActor(rules.policy, request, verify);
  const allowed = grant(
    rules,
    caller.principal,
    action,
    target,
    yield* Clock.currentTimeMillis,
  );
  if (!allowed) return yield* Effect.fail(deny());
  const authority = yield* Schema.decodeEffect(Authority)({
    expires: caller.expires,
    policyVersion: policy.version,
    ...(allowed.delegation ? { delegation: allowed.delegation } : {}),
  }).pipe(Effect.mapError(refused));
  return {
    rules,
    authority,
    principal: caller.principal,
    intent,
    sessionActiveAt: caller.sessionActiveAt,
  };
});
export type Session = Effect.Success<ReturnType<typeof authorize>>;

export const current = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  session: Session,
) {
  const {
    rules,
    authority,
    principal,
    intent: { action, target },
  } = session;
  const latest = yield* Effect.tryPromise({
    try: () => bucket.head(policyKey(target)),
    catch: refused,
  });
  const now = yield* Clock.currentTimeMillis;
  if (
    latest?.version !== authority.policyVersion ||
    now >= authority.expires ||
    !grant(rules, principal, action, target, now)
  )
    return yield* Effect.fail(deny());
  return now;
});

function savedEntry(
  kv: Pick<SyncKvStorage, "get">,
  action: Exclude<Intent["action"], "Deliver">,
  target: typeof Target.Type,
) {
  const value = kv.get(journalKey(action, target.operation));
  if (value === undefined) return undefined;
  const entry = Schema.decodeUnknownOption(JournalEntry)(value, {
    onExcessProperty: "error",
  });
  if (Option.isNone(entry)) return null;
  const { input, authority } = entry.value;
  const { scope, operation, plan, generation } = input;
  if (
    !authority ||
    input.action._tag !== action ||
    !sameTarget({ scope, operation, plan, generation }, target)
  )
    return null;
  return { ...entry.value, authority };
}

type Saved = NonNullable<ReturnType<typeof savedEntry>>;
function receipt(record: Saved) {
  return Response.json(
    {
      ...record.receipt,
      actor: record.input.actor,
      delegator: record.authority.delegation?.delegator ?? null,
    },
    { headers: { "Cache-Control": "no-store" } },
  );
}

// Replays need a current grant for the original actor, even after settlement.
// A past receipt cannot renew an expired approval or re-issue an external write.
export function replay(kv: SyncKvStorage, session: Session) {
  const {
    intent: { action, target },
    principal,
    authority,
  } = session;
  if (action === "Deliver") return;
  const prior = savedEntry(kv, action, target);
  if (prior === undefined) return;
  if (!prior) return deny(409);
  return prior.input.actor === principal &&
    sameDelegation(prior.authority.delegation, authority.delegation)
    ? receipt(prior)
    : deny();
}

function validParticipant(
  kv: SyncKvStorage,
  session: Session,
  action: "Request" | "Approve" | "Start",
  now: number,
) {
  const {
    intent: { target },
    rules,
    authority,
  } = session;
  const prior = savedEntry(kv, action, target);
  if (
    !prior ||
    prior.authority.policyVersion !== authority.policyVersion ||
    now >= prior.authority.expires
  )
    return;
  const permission = grant(rules, prior.input.actor, action, target, now);
  if (
    !permission ||
    !sameDelegation(permission.delegation, prior.authority.delegation)
  )
    return;
  return prior.input.actor;
}

// A changed policy invalidates pending authority conservatively. Never move an
// old approval to a replacement delegation, even if the same agent returns.
export const checkRelease = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  bucket: R2Bucket,
  store: R2Bucket,
  session: Session,
) {
  const {
    intent: { action, target },
    principal,
    rules,
  } = session;
  const { expires, selection, ...proof } = yield* verifyCandidate(
    bucket,
    target,
    yield* Clock.currentTimeMillis,
    rules.policy.changeScope
      ? { store, actor: changeAuthority(rules.policy, principal) }
      : undefined,
  ).pipe(Effect.mapError(() => deny(409)));
  const now = yield* current(bucket, session);
  if (
    selection &&
    ![selection.approvedBy, selection.selectedBy, selection.verifiedBy].every(
      (id) => active(rules, id, now),
    )
  )
    return yield* Effect.fail(deny());
  if (expires <= now || !grant(rules, proof.verifier, "Approve", target, now))
    return yield* Effect.fail(deny());
  const requester =
    action === "Request"
      ? principal
      : validParticipant(kv, session, "Request", now);
  if (!requester || requester === proof.verifier)
    return yield* Effect.fail(deny());
  if (action === "Approve" && principal !== proof.verifier)
    return yield* Effect.fail(deny());
  if (
    (action === "Start" || action === "Deliver") &&
    validParticipant(kv, session, "Approve", now) !== proof.verifier
  )
    return yield* Effect.fail(deny());
  if (
    action === "Deliver" &&
    validParticipant(kv, session, "Start", now) !== principal
  )
    return yield* Effect.fail(deny());
  return { proof, now };
});

export const checkRollback = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  store: R2Bucket,
  session: Session,
  generation: typeof Target.Type.generation = session.intent.target.generation,
) {
  const { plan } = session.intent.target;
  const proof = yield* verifyRetained(
    store,
    plan.release,
    plan.evidence,
    generation,
  ).pipe(Effect.mapError(() => deny(409)));
  const now = yield* current(bucket, session);
  return { proof, now };
});

export const Report = Schema.Struct({
  target: Target,
  observer: Principal,
  observedAt: Change.fields.action.cases.Observe.fields.observedAt.schema,
  healthy: Schema.Boolean,
});

const SignedReport = Schema.Struct({ ...Report.fields, authority: Authority });
const refreshKey = (target: typeof Target.Type) =>
  "refresh:" + target.operation;

// Preserve the original Observe receipt. One replaceable timestamp per
// operation can renew its freshness, never its target, actor or outcome.
export function acceptedReport(
  kv: Pick<SyncKvStorage, "get">,
  target: typeof Target.Type,
) {
  const prior = savedEntry(kv, "Observe", target);
  if (!prior) return;
  const { input, authority, receipt } = prior;
  const { action, actor } = input;
  if (
    !input.allowed ||
    action._tag !== "Observe" ||
    !action.fresh ||
    action.observedAt === undefined ||
    authority.delegation ||
    receipt.operation !== target.operation ||
    receipt.generation !== target.generation ||
    receipt.result !== (action.healthy ? "verified" : "failed")
  )
    return;
  const latest = kv.get(refreshKey(target));
  if (latest === undefined)
    return {
      target,
      observer: actor,
      healthy: action.healthy,
      observedAt: action.observedAt,
      authority,
    };
  if (
    !Schema.is(SignedReport)(latest) ||
    !sameTarget(latest.target, target) ||
    latest.observer !== actor ||
    latest.healthy !== action.healthy ||
    latest.authority.delegation ||
    latest.observedAt <= action.observedAt
  )
    return;
  return latest;
}

export function refreshObservation(
  kv: SyncKvStorage,
  session: Session,
  report: typeof Report.Type,
) {
  const { target } = session.intent;
  const prior = acceptedReport(kv, target);
  if (
    !prior ||
    prior.observer !== session.principal ||
    report.healthy !== prior.healthy ||
    report.observedAt < prior.observedAt
  )
    return false;
  const key = refreshKey(target);
  if (report.observedAt === prior.observedAt) return kv.get(key) !== undefined;
  kv.put(key, SignedReport.make({ ...report, authority: session.authority }));
  return true;
}

export function signedObservation(
  kv: SyncKvStorage,
  rules: typeof Rules.Type,
  target: typeof Target.Type,
  report: typeof Report.Type,
  now: number,
) {
  const accepted = acceptedReport(kv, target);
  const recovery = rollbackRecovery(kv, target);
  const since = kv.get("appliedAt");
  if (
    !accepted ||
    recovery === null ||
    recovery?.operator === report.observer ||
    accepted.observer !== report.observer ||
    accepted.observedAt !== report.observedAt ||
    accepted.healthy !== report.healthy ||
    !sameTarget(target, report.target) ||
    !Schema.is(Schema.Natural)(since) ||
    report.observedAt < since ||
    report.observedAt > now ||
    now - report.observedAt > 30_000 ||
    !grant(rules, report.observer, "Observe", target, now)
  )
    return;
  return accepted.authority;
}

export const observation = Effect.fnUntraced(function* (
  kv: SyncKvStorage,
  bucket: R2Bucket,
  session: Session,
) {
  const {
    intent: { target },
    principal,
  } = session;
  const since = kv.get("appliedAt");
  const applied = kv.get("applied");
  const recovery = rollbackRecovery(kv, target);
  if (
    !Schema.is(Target)(applied) ||
    !Schema.is(Schema.Natural)(since) ||
    !sameTarget(applied, target) ||
    recovery === null ||
    recovery?.operator === principal
  )
    return yield* Effect.fail(deny(409));
  const { text } = yield* controlRecord(bucket, target.scope + "/observation");
  const report = yield* Schema.decodeEffect(Schema.fromJsonString(Report))(
    text,
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(refused));
  const now = yield* current(bucket, session);
  if (
    report.observer !== principal ||
    !sameTarget(report.target, target) ||
    report.observedAt < since ||
    report.observedAt > now ||
    now - report.observedAt > 30_000
  )
    return yield* Effect.fail(deny(409));
  return { ...report, now };
});
