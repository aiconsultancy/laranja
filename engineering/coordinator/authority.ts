import type {
  R2Bucket,
  R2ObjectBody,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { changeAuthority } from "../../src/hosts/access.ts";
import { Principal, type State as Pilot } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import {
  alreadyLive,
  Change,
  type Environment,
  isRollback,
  promotionProof,
  rollbackPlan,
  rollbackProof,
} from "./environment.ts";
import { authenticatedActor } from "./identity.ts";
import {
  Authority,
  type ExecutionReader as Reader,
  executionEntry,
  JournalEntry,
  journalKey,
  reconcileKey,
  RecoveryReceipt,
  rollbackRecovery,
} from "./journal.ts";
import {
  Delegation,
  Rules,
  active,
  grant,
  type RequiredGrant,
} from "./permissions.ts";
import { verifyCandidate, verifyRetained } from "./proof.ts";
import { possibleRollback } from "./snapshot.ts";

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
const policyKey = (scope: typeof Target.Type.scope) => scope + "/rules";

interface ControlReader {
  get(
    key: string,
  ): Promise<Pick<R2ObjectBody, "version" | "size" | "text"> | null>;
  head(key: string): Promise<Pick<R2ObjectBody, "version"> | null>;
}

// Pinned records must retain every original byte. R2's text() can
// discard a BOM or replace malformed UTF-8 before digest verification.
const controlBytes = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  key: string,
) {
  const item = yield* Effect.tryPromise({
    try: () => bucket.get(key),
    catch: refused,
  });
  if (!item || item.size > 65536) return yield* Effect.fail(deny());
  const bytes = yield* Effect.tryPromise({
    try: () => item.arrayBuffer(),
    catch: refused,
  });
  if (bytes.byteLength !== item.size) return yield* Effect.fail(deny());
  return { bytes, version: item.version };
});

export const pinnedControl = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  key: string,
) {
  const { bytes, version } = yield* controlBytes(bucket, key);
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => deny(409),
  });
  return { bytes, text, version };
});

export const controlRecord = Effect.fnUntraced(function* (
  bucket: ControlReader,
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
  bucket: ControlReader,
  request: Request,
  intent: Intent,
  verify?: Parameters<typeof authenticatedActor>[2],
) {
  const { action, target } = intent;
  const policy = yield* controlRecord(bucket, policyKey(target.scope));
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

// Keep the original policy check before ownership and confirm the exact
// version again afterwards. This narrows races, but cannot fence R2 writes
// against the SQLite commit. The operator must hold exclusive custody.
export const policyWindow = Effect.fnUntraced(function* (
  bucket: ControlReader,
  scope: typeof Target.Type.scope,
  version: typeof Authority.Type.policyVersion,
  ownership?: { writer: Effect.Effect<boolean, Response>; started: number },
) {
  const head = Effect.tryPromise({
    try: () => bucket.head(policyKey(scope)),
    catch: refused,
  });
  if ((yield* head)?.version !== version) return yield* Effect.fail(deny());
  if (!ownership)
    return { available: true, at: yield* Clock.currentTimeMillis };
  const available = yield* ownership.writer;
  const checked = yield* Clock.currentTimeMillis;
  if ((yield* head)?.version !== version) return yield* Effect.fail(deny());
  const at = yield* Clock.currentTimeMillis;
  if (!(ownership.started <= checked && checked <= at))
    return yield* Effect.fail(deny());
  return { available, at };
});

// Also used synchronously at the SQLite acknowledgement boundary.
export function authorityTime(session: Session, now: number, since: number) {
  const {
    rules,
    authority,
    principal,
    intent: { action, target },
  } = session;
  return since <= now &&
    session.sessionActiveAt(since) &&
    session.sessionActiveAt(now) &&
    now < authority.expires &&
    grant(rules, principal, action, target, now)
    ? now
    : undefined;
}

export const current = Effect.fnUntraced(function* (
  bucket: ControlReader,
  session: Session,
  admission?: { writer: Effect.Effect<void, Response>; started: number },
) {
  const { at } = yield* policyWindow(
    bucket,
    session.intent.target.scope,
    session.authority.policyVersion,
    admission && {
      writer: admission.writer.pipe(Effect.as(true)),
      started: admission.started,
    },
  );
  if (authorityTime(session, at, admission?.started ?? at) === undefined)
    return yield* Effect.fail(deny());
  return at;
});

function savedEntry(
  kv: Reader,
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
  kv: Reader,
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
  writer?: Effect.Effect<void, Response>,
) {
  const {
    intent: { target },
    principal,
    rules,
  } = session;
  const started = yield* Clock.currentTimeMillis;
  const evidence = yield* verifyCandidate(
    bucket,
    target,
    started,
    rules.policy.changeScope
      ? { store, actor: changeAuthority(rules.policy, principal) }
      : undefined,
  ).pipe(Effect.mapError(() => deny(409)));
  const now = yield* current(bucket, session, writer && { writer, started });
  const validAt = (at: number) =>
    at >= now && releaseProofValid(kv, session, evidence, at);
  if (!validAt(now)) return yield* Effect.fail(deny());
  const { expires: _, selection: __, ...proof } = evidence;
  return { proof, now, validAt };
});

// Projection can outlive a verifier grant, selection, proof or earlier
// participant. Reuse the same predicates at the final policy sample.
export function releaseProofValid(
  kv: Reader,
  session: Session,
  proof: Effect.Success<ReturnType<typeof verifyCandidate>>,
  at: number,
) {
  const {
    intent: { action, target },
    principal,
    rules,
  } = session;
  const { expires, selection } = proof;
  if (expires <= at) return false;
  if (
    selection &&
    ![selection.approvedBy, selection.selectedBy, selection.verifiedBy].every(
      (id) => active(rules, id, at),
    )
  )
    return false;
  if (!grant(rules, proof.verifier, "Approve", target, at)) return false;
  const requester =
    action === "Request"
      ? principal
      : validParticipant(kv, session, "Request", at);
  if (!requester || requester === proof.verifier) return false;
  if (action === "Approve" && principal !== proof.verifier) return false;
  if (
    (action === "Start" || action === "Deliver") &&
    validParticipant(kv, session, "Approve", at) !== proof.verifier
  )
    return false;
  if (
    action === "Deliver" &&
    validParticipant(kv, session, "Start", at) !== principal
  )
    return false;
  return true;
}

export const checkRollback = Effect.fnUntraced(function* (
  bucket: R2Bucket,
  store: R2Bucket,
  session: Session,
  generation: typeof Target.Type.generation = session.intent.target.generation,
  writer?: Effect.Effect<void, Response>,
) {
  const { plan } = session.intent.target;
  const admission = writer && {
    writer,
    started: yield* Clock.currentTimeMillis,
  };
  const proof = yield* verifyRetained(
    store,
    plan.release,
    plan.evidence,
    generation,
  ).pipe(Effect.mapError(() => deny(409)));
  const now = yield* current(bucket, session, admission);
  return { proof, now };
});

export const Report = Schema.Struct({
  target: Target,
  observer: Principal,
  observedAt: Change.fields.action.cases.Observe.fields.observedAt.schema,
  healthy: Schema.Boolean,
});

const SignedReport = Schema.Struct({ ...Report.fields, authority: Authority });
export const refreshKey = (target: typeof Target.Type) =>
  "refresh:" + target.operation;

// Preserve the original Observe receipt. One replaceable timestamp per
// operation can renew its freshness, never its target, actor or outcome.
function reportHistory(kv: Reader, target: typeof Target.Type) {
  const prior = savedEntry(kv, "Observe", target);
  if (!prior) return;
  const { input, authority, receipt } = prior;
  const { action, actor } = input;
  if (
    !input.allowed ||
    action._tag !== "Observe" ||
    !action.fresh ||
    action.observedAt === undefined ||
    action.observedAt >= authority.expires ||
    authority.delegation ||
    receipt.operation !== target.operation ||
    receipt.generation !== target.generation ||
    receipt.result !== (action.healthy ? "verified" : "failed")
  )
    return;
  const first = {
    target,
    observer: actor,
    healthy: action.healthy,
    observedAt: action.observedAt,
    authority,
  };
  const latest = kv.get(refreshKey(target));
  if (latest === undefined) return { first, latest: first };
  if (
    !Schema.is(SignedReport)(latest) ||
    !sameTarget(latest.target, target) ||
    latest.observer !== actor ||
    latest.healthy !== action.healthy ||
    latest.authority.delegation ||
    latest.observedAt >= latest.authority.expires ||
    latest.observedAt <= action.observedAt
  )
    return;
  return { first, latest };
}

export function unobserved(kv: Reader, target: typeof Target.Type) {
  return (
    kv.get(journalKey("Observe", target.operation)) === undefined &&
    kv.get(refreshKey(target)) === undefined
  );
}

type State = typeof Environment.definition.state.Type;
// A retained decision fixes either an exact use time or a window.
// Unknown admission times still have to fit before the grant expires.
export type PolicyUse = {
  readonly policyVersion: typeof Authority.Type.policyVersion;
  readonly from: number;
  readonly through: number;
  readonly grants: readonly RequiredGrant[];
};
export function policyUse(
  { policyVersion }: Pick<typeof Authority.Type, "policyVersion">,
  from: number,
  through = from,
  grants: readonly RequiredGrant[] = [],
): PolicyUse {
  return { policyVersion, from, through, grants };
}
type Admission = {
  readonly steps: PolicyUse[];
};
type Phase =
  | State
  | { _tag: "settled"; observer: typeof Principal.Type; state: State };

function participant(
  kv: Reader,
  target: typeof Target.Type,
  action: "Request" | "Approve",
) {
  const prior = savedEntry(kv, action, target);
  if (
    !prior ||
    !prior.input.allowed ||
    prior.receipt.operation !== target.operation ||
    prior.receipt.generation !== target.generation ||
    prior.receipt.result !== (action === "Request" ? "reserved" : "approved")
  )
    return;
  return prior;
}

// Check exactly the admission records that can exist at this phase. A
// policy replacement may prevent progress without erasing a reservation.
function promotionWindow(
  kv: Reader,
  base: typeof Target.Type,
  phase: Exclude<Phase, { _tag: "recovering" }>,
  original: typeof Pilot.Type,
  executor?: typeof Principal.Type,
) {
  const request = participant(kv, base, "Request");
  if (request?.input.action._tag !== "Request") return;
  const { actor, action } = request.input;
  const { delegation, policyVersion, expires } = request.authority;
  const { proof } = action;
  if (
    !action.compatible ||
    !proof ||
    !promotionProof(base.plan, proof, base.generation) ||
    actor === proof.verifier ||
    executor === actor ||
    executor === proof.verifier ||
    (delegation &&
      (delegation.agent !== actor ||
        !actor.startsWith("service:") ||
        !delegation.delegator.startsWith("user:") ||
        delegation.delegator === proof.verifier ||
        !sameTarget({ ...delegation, scope: base.scope }, base)))
  )
    return;
  // Promotion evidence fixes a single base generation. It cannot
  // have been live before that promotion was even requested.
  const retained = phase._tag === "settled" ? phase.state : phase;
  if (
    proof.id === original.currentEvidence ||
    proof.id === original.previousEvidence ||
    proof.id === retained.previous?.evidence ||
    ((phase._tag !== "settled" || retained.failed) &&
      proof.id === retained.liveEvidence) ||
    (phase._tag === "settled" &&
      retained._tag !== "idle" &&
      retained._tag !== "recovering" &&
      proof.id === retained.plan.evidence)
  )
    return;
  if (phase._tag === "settled") {
    if (phase.observer === actor || phase.observer === proof.verifier) return;
    // Failure leaves the previous verified site in place.
    if (phase.state.failed && alreadyLive(phase.state, base.plan)) return;
  } else if (
    (phase._tag !== "idle" &&
      (phase.requester !== actor || phase.verifier !== proof.verifier)) ||
    alreadyLive(phase, base.plan)
  )
    return;
  const grants: RequiredGrant[] = [
    { principal: actor, target: base, action: "Request", delegation },
    { principal: proof.verifier, target: base, action: "Approve" },
  ];
  if (executor)
    grants.push({ principal: executor, target: base, action: "Start" });
  const through = Math.min(expires, delegation?.expires ?? expires) - 1;
  // Cancel clears the participants from the snapshot. An approval is
  // optional in that case, but a retained one must still match.
  if (phase._tag === "reserved" || phase._tag === "idle") {
    if (kv.get(journalKey("Approve", base.operation)) === undefined)
      return { through, policyVersion, grants };
    if (phase._tag === "reserved") return;
  }
  const approval = participant(kv, base, "Approve");
  if (
    approval?.input.action._tag !== "Approve" ||
    !approval.input.action.fresh ||
    approval.authority.policyVersion !== policyVersion ||
    approval.authority.delegation ||
    approval.input.actor !== proof.verifier ||
    (phase._tag !== "settled" &&
      phase._tag !== "idle" &&
      phase.approver !== proof.verifier)
  )
    return;
  return {
    through: Math.min(through, approval.authority.expires - 1),
    policyVersion,
    grants,
  };
}

const samePlan = Schema.toEquivalence(Target.fields.plan);

function rollbackWindow(
  kv: Reader,
  target: typeof Target.Type,
  phase: Extract<Phase, { _tag: "executing" | "recovering" | "settled" }>,
  entry: NonNullable<ReturnType<typeof executionEntry>>,
  through: number,
  original: typeof Pilot.Type,
): Admission | undefined {
  const { action, actor, generation } = entry.input;
  const recovery = rollbackRecovery(kv, target);
  if (
    action._tag !== "Rollback" ||
    phase._tag === "executing" ||
    !action.artifactVerified ||
    !rollbackProof(target.plan, action.proof, generation) ||
    kv.get(journalKey("Start", target.operation)) !== undefined ||
    kv.get(journalKey("Approve", target.operation)) !== undefined ||
    recovery === null ||
    (recovery &&
      (recovery.original !== actor ||
        recovery.recordedAt > through ||
        recovery.recordedAt >= recovery.authority.expires))
  )
    return;
  const { proof } = action;
  const retained = phase._tag === "settled" ? phase.state : phase;
  if (!possibleRollback(original, retained, generation, proof)) return;
  if (phase._tag === "recovering") {
    const plan = rollbackPlan({ ...phase, _tag: "idle" });
    if (
      !plan ||
      !samePlan(plan, target.plan) ||
      phase.verifier !== action.proof.verifier
    )
      return;
  } else {
    if (
      phase.observer === proof.verifier ||
      phase.observer === recovery?.operator
    )
      return;
    if (phase.state._tag === "recovering") {
      // A failed rollback is followed by recovery to live. A retry of
      // the same evidence must agree exactly. If we had two slots,
      // only Import or the immediately preceding promotion made them.
      const next = executionEntry(kv, phase.state)?.input.action;
      if (
        next?._tag !== "Rollback" ||
        (proof.id !== next.proof.id &&
          generation > original.generation &&
          next.proof.generation !== generation - 1)
      )
        return;
    }
  }
  const reserved = { ...target, generation };
  const steps = [
    policyUse(
      entry.authority,
      0,
      Math.min(entry.authority.expires - 1, through),
      [
        {
          action: "Rollback",
          principal: actor,
          target: reserved,
        },
      ],
    ),
  ];
  if (recovery)
    steps.push(
      policyUse(recovery.authority, recovery.recordedAt, recovery.recordedAt, [
        {
          action: "Rollback",
          principal: recovery.operator,
          target,
          replacing: { actor, reserved },
        },
      ]),
    );
  return { steps };
}

// The applied operation and any open successor share these admission
// checks. Bound Activate by the earliest authority expiry, not by whether
// a grant remains current at acknowledgement or inspection.
export function admissionWindow(
  kv: Reader,
  target: typeof Target.Type,
  phase: Phase,
  through: number,
  original: typeof Pilot.Type,
): Admission | undefined {
  if (
    target.plan.kind !== "static" ||
    (phase._tag !== "idle" &&
      kv.get(journalKey("Cancel", target.operation)) !== undefined)
  )
    return;
  if (
    phase._tag === "reserved" ||
    phase._tag === "approved" ||
    phase._tag === "idle"
  ) {
    if (
      rollbackRecovery(kv, target) !== undefined ||
      isRollback(target.plan) ||
      kv.get(journalKey("Start", target.operation)) !== undefined
    )
      return;
    const window = promotionWindow(kv, target, phase, original);
    if (!window) return;
    return { steps: [{ ...window, from: 0 }] };
  }
  const entry = executionEntry(kv, target);
  if (!entry || entry.authority.delegation) return;
  const { action, actor, generation } = entry.input;
  if (
    phase._tag === "settled"
      ? phase.observer === actor
      : phase.executor !== actor
  )
    return;
  const latest = Math.min(through, entry.authority.expires - 1);
  if (action._tag === "Rollback")
    return rollbackWindow(kv, target, phase, entry, through, original);
  if (
    phase._tag === "recovering" ||
    !actor.startsWith("service:") ||
    rollbackRecovery(kv, target) !== undefined ||
    action._tag !== "Start" ||
    !action.fresh ||
    !action.compatible ||
    !action.requesterGranted ||
    !action.approverGranted
  )
    return;
  const window = promotionWindow(
    kv,
    { ...target, generation },
    phase,
    original,
    actor,
  );
  if (!window || window.policyVersion !== entry.authority.policyVersion) return;
  return {
    steps: [
      policyUse(
        entry.authority,
        0,
        Math.min(latest, window.through),
        window.grants,
      ),
    ],
  };
}

// Each Cancel clears its own reservation. An Admin can cancel under a replacement policy.
function cancelledWindow(
  kv: Reader,
  state: Extract<State, { _tag: "idle" }>,
  input: Change,
  authority: typeof Authority.Type,
  original: typeof Pilot.Type,
) {
  const { scope, operation, generation, plan, actor } = input;
  const target = { scope, operation, generation, plan };
  if (
    authority.delegation ||
    !unobserved(kv, target) ||
    kv.get(reconcileKey(target)) !== undefined
  )
    return;
  const window = admissionWindow(
    kv,
    target,
    state,
    authority.expires - 1,
    original,
  );
  if (!window) return;
  window.steps.push(
    policyUse(authority, 0, authority.expires - 1, [
      { action: "Cancel", principal: actor, target },
    ]),
  );
  return window;
}

function openWindow(
  kv: Reader,
  state: State,
  through: number,
  original: typeof Pilot.Type,
) {
  if (state._tag === "idle") return { steps: [] };
  if (!unobserved(kv, state)) return;
  return admissionWindow(kv, state, state, through, original);
}

const decodeRecovery = Schema.decodeUnknownOption(RecoveryReceipt, {
  onExcessProperty: "error",
});
export function reconciliation(
  kv: Reader,
  target: typeof Target.Type,
  since: number,
  now: number,
) {
  const value = kv.get(reconcileKey(target));
  if (value === undefined) return { at: since, steps: [], operator: undefined };
  const saved = Option.getOrUndefined(decodeRecovery(value));
  if (
    saved &&
    sameTarget(saved.target, target) &&
    !saved.authority.delegation &&
    saved.acknowledgedAt >= since &&
    saved.acknowledgedAt <= now &&
    saved.acknowledgedAt < saved.authority.expires
  )
    return {
      at: saved.acknowledgedAt,
      operator: saved.operator,
      steps: [
        policyUse(saved.authority, saved.acknowledgedAt, saved.acknowledgedAt, [
          // Human receipts predate the project check. Replay their original
          // Cancel grant. Service receipts always required a direct role.
          {
            action: "Cancel",
            direct: saved.operator.startsWith("service:")
              ? "recovery"
              : undefined,
            principal: saved.operator,
            target,
          },
        ]),
      ],
    };
  return undefined;
}

export const observationWindowMs = 30_000;
const decodeRetainedReport = Schema.decodeUnknownOption(SignedReport, {
  onExcessProperty: "error",
});

// A refresh can only extend an already valid observation. Check both
// decisions at their own timestamps, without reapplying today's policy.
export function observationTimes(
  kv: Reader,
  target: typeof Target.Type,
  since: number,
  reconciled: NonNullable<ReturnType<typeof reconciliation>>,
  now: number,
) {
  const history = reportHistory(kv, target);
  if (!history) return;
  const { first, latest } = history;
  const settledAfter = Math.max(first.observedAt, reconciled.at);
  if (
    (latest !== first && Option.isNone(decodeRetainedReport(latest))) ||
    first.observer === reconciled.operator ||
    !first.observer.startsWith("service:") ||
    first.observedAt < since ||
    settledAfter >= first.authority.expires ||
    settledAfter - first.observedAt > observationWindowMs ||
    latest.observedAt > now ||
    Math.max(settledAfter, latest.observedAt) >= latest.authority.expires
  )
    return;
  const observation = ({ authority, observedAt }: typeof first) =>
    policyUse(
      authority,
      Math.max(observedAt, settledAfter),
      Math.min(observedAt + observationWindowMs, authority.expires - 1),
      [{ action: "Observe", principal: first.observer, target }],
    );
  return {
    first,
    latest,
    after: [...reconciled.steps, observation(first)],
    refresh: first === latest ? undefined : observation(latest),
    restoreAfter: Math.max(settledAfter, latest.observedAt),
  };
}

// Keep the refresh separate until dated approvals and renewals are
// available. It can interleave with cancellations and the next admission.
export type JournalWindow = {
  readonly cancellations: readonly PolicyUse[];
  readonly refresh: PolicyUse | undefined;
  readonly admission: readonly PolicyUse[];
  readonly dispatched: boolean;
  readonly through: number;
  readonly after: readonly PolicyUse[];
};

export function journalChronology(
  kv: Reader,
  original: typeof Pilot.Type,
  retained: State,
  applied: typeof Target.Type | null,
  appliedAt: number | undefined,
  now: number,
) {
  const windows: JournalWindow[] = [];
  let cancellations: PolicyUse[] = [];
  let refresh: PolicyUse | undefined;
  let restoreAfter = 0;
  let settledAt = 0;

  function record(
    input: Change,
    authority: typeof Authority.Type,
    after: State,
  ) {
    const { action, scope, operation, plan, generation } = input;
    if (action._tag === "Cancel") {
      if (after._tag !== "idle") return false;
      const admission = cancelledWindow(kv, after, input, authority, original);
      if (!admission) return false;
      cancellations.push(...admission.steps);
      return true;
    }
    // A takeover can precede a refresh, never the first settlement.
    if (action._tag === "Rollback") {
      const claim = rollbackRecovery(
        kv,
        { scope, operation, plan, generation: after.generation },
        now,
      );
      if (claim === null || (claim && claim.recordedAt < settledAt))
        return false;
    }
    // Each reservation is checked in full at Cancel, Observe or finish.
    if (action._tag !== "Observe") return true;
    if (!applied || appliedAt === undefined) return false;
    const target = { scope, operation, plan, generation };
    const latest = generation === applied.generation;
    const since = latest ? appliedAt : restoreAfter;
    const upper = latest ? now : appliedAt;
    const reconciled = reconciliation(kv, target, since, upper);
    if (!reconciled) return false;
    const times = observationTimes(kv, target, since, reconciled, upper);
    if (
      !times ||
      (latest && times.first.healthy === (retained.failed === true))
    )
      return false;
    const { first } = times;
    // Earlier acknowledgement times were overwritten. They must fit
    // before both the first report and any Reconcile.
    const through = latest
      ? appliedAt
      : Math.min(first.observedAt, reconciled.steps[0]?.from ?? upper);
    const admission = admissionWindow(
      kv,
      target,
      {
        _tag: "settled",
        observer: first.observer,
        state: latest ? retained : after,
      },
      through,
      original,
    );
    if (!admission) return false;
    windows.push({
      cancellations,
      refresh,
      admission: admission.steps,
      dispatched: true,
      through,
      after: times.after,
    });
    cancellations = [];
    refresh = times.refresh;
    settledAt = Math.max(first.observedAt, reconciled.at);
    restoreAfter = times.restoreAfter;
    return true;
  }

  function finish(acknowledged: boolean, pending: boolean) {
    const through = acknowledged && appliedAt !== undefined ? appliedAt : now;
    const admission = openWindow(kv, retained, through, original);
    if (!admission) return;
    const reconciled = acknowledged
      ? applied && reconciliation(kv, applied, through, now)
      : { steps: [] };
    if (!reconciled) return;
    windows.push({
      cancellations,
      refresh,
      admission: admission.steps,
      dispatched: acknowledged || pending,
      through,
      after: reconciled.steps,
    });
    return { windows, restoreAfter };
  }
  return { record, finish };
}

function acceptedReport(
  kv: Reader,
  target: typeof Target.Type,
  since: number,
  now: number,
) {
  const saved = reconciliation(kv, target, since, now);
  return saved && observationTimes(kv, target, since, saved, now)?.latest;
}

export function refreshObservation(
  kv: SyncKvStorage,
  session: Session,
  report: typeof Report.Type,
  now: number,
) {
  const { target } = session.intent;
  const since = kv.get("appliedAt");
  if (!Schema.is(Schema.Natural)(since)) return false;
  const prior = acceptedReport(kv, target, since, now);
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
  const since = kv.get("appliedAt");
  if (!Schema.is(Schema.Natural)(since)) return;
  const accepted = acceptedReport(kv, target, since, now);
  const recovery = rollbackRecovery(kv, target, since);
  if (
    !accepted ||
    recovery === null ||
    recovery?.operator === report.observer ||
    accepted.observer !== report.observer ||
    accepted.observedAt !== report.observedAt ||
    accepted.healthy !== report.healthy ||
    !sameTarget(target, report.target) ||
    report.observedAt < since ||
    report.observedAt > now ||
    now - report.observedAt > observationWindowMs ||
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
  if (!Schema.is(Schema.Natural)(since)) return yield* Effect.fail(deny(409));
  const recovery = rollbackRecovery(kv, target, since);
  if (
    !Schema.is(Target)(applied) ||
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
  const reconciled = reconciliation(kv, target, since, now);
  if (
    !reconciled ||
    reconciled.operator === principal ||
    report.observer !== principal ||
    !sameTarget(report.target, target) ||
    report.observedAt < since ||
    report.observedAt > now ||
    now - report.observedAt > observationWindowMs
  )
    return yield* Effect.fail(deny(409));
  return { ...report, now };
});
