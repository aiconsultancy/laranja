import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import {
  authorityTime,
  authorize,
  pinnedControl,
  controlBytes,
  controlRecord,
  current,
  deny,
  type JournalWindow,
  type Session,
  policyUse,
  type PolicyUse,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import { ApprovalReceipt, OrderDigest } from "./handover-order.ts";
import {
  ApprovedOrder,
  HandoverApproval,
  Order,
  readConfirmation,
  ReopeningAttempts,
  reopeningAttemptsKey,
  reopeningKey,
  StoredConfirmation,
} from "./handover-records.ts";
import {
  currentHandover,
  idlePointer,
  transitionReceipts,
  inspectTransfer,
  decodeSource,
  ImportSource,
  HandoverInstruction,
  type InspectionStore,
} from "./handover.ts";
import { Authority, slots } from "./journal.ts";
import {
  grant,
  matchesProject,
  compatibleGrants,
  possibleGrant,
  type GrantFact,
  type RequiredGrant,
  type Rules,
} from "./permissions.ts";
import { sha256 } from "./proof.ts";
import { readClose, restoreOrderKey, StoredClose } from "./restore-close.ts";

export {
  Confirmation,
  HandoverApproval,
  ReopeningAttempts,
  reopeningAttemptsKey,
  reopeningKey,
} from "./handover-records.ts";
interface OrderBindings {
  readonly CONTROL: R2Bucket;
  readonly HANDOVER?: string;
}
// Cancel checks direct production Admin independently of application
// rollback. Check the bound production project on every channel below.
const channels = {
  operator: { key: "/handover", action: "Cancel" },
  inspector: { key: "/handover", action: "Cancel" },
  approver: { key: "/handover", action: "Approve" },
  reader: { key: "/handover-receipt", action: "Cancel" },
} as const;
type CheckedOrder = {
  readonly digest: typeof OrderDigest.Type;
  readonly order: typeof Order.Type;
  readonly session: Pick<Session, "rules" | "authority">;
};
export type ReadStore = { readonly get: (key: string) => unknown };

const conflict = () => deny(409);
const strict = { onExcessProperty: "error" } as const;
const decodeOrder = Schema.decodeEffect(Schema.fromJsonString(Order), strict);
const decodeApproval = Schema.decodeUnknownOption(HandoverApproval, strict);
export const sameOrder = Schema.toEquivalence(Order);
const Json = Schema.fromJsonString(Schema.Unknown);
const canonical = (text: string) =>
  Schema.decodeEffect(Json)(text).pipe(
    Effect.flatMap(Schema.encodeEffect(Json)),
    Effect.mapError(conflict),
  );
const approvalPrefix = "handover:approval:";
export const hasApprovals = (kv: InspectionStore) =>
  Array.from(kv.list({ prefix: approvalPrefix, limit: 1 })).length > 0;
export const approvalKey = (digest: typeof OrderDigest.Type) =>
  approvalPrefix + digest;
const executionPrefix = "handover:execution:";
const executionKey = (digest: typeof OrderDigest.Type) =>
  executionPrefix + digest;

// The approval behind an order's SQLite effect: the latest staging for Import,
// otherwise the committed transition. Renewing an approval never changes it.
export const recordExecution = (
  kv: Pick<SyncKvStorage, "put">,
  approval: typeof HandoverApproval.Type,
) => kv.put(executionKey(approval.digest), approval);
export const executedBy = (kv: ReadStore, digest: typeof OrderDigest.Type) =>
  Option.getOrUndefined(decodeApproval(kv.get(executionKey(digest))));

// Inspect the grant at the recorded decision time. Expiry since then must
// not erase valid historical evidence.
export function validDecision(
  {
    order: {
      operator,
      approval: { requester, approver },
    },
    authority,
    approvedAt,
  }: typeof HandoverApproval.Type,
  now: number,
) {
  return (
    approvedAt <= now &&
    approvedAt < authority.expires &&
    !authority.delegation &&
    approver !== requester &&
    approver !== operator
  );
}

// A later renewal can corroborate an order, but cannot prove an earlier
// stamp. Execution records preserve the exact approval that admitted them.
// The old approval cannot have been used after its replacement.
export const sameDecision = Schema.toEquivalence(HandoverApproval);
export function decisionWindow(
  kv: ReadStore,
  approval: typeof HandoverApproval.Type,
  now: number,
  execution: typeof HandoverApproval.Type,
) {
  if (!validDecision(approval, now)) return undefined;
  const through = approval.authority.expires - 1;
  const executed = sameDecision(approval, execution);
  const value = kv.get(approvalKey(approval.digest));
  // Once superseded, an Import may be the only execution naming an
  // occupied operation. Require its independent approval to match.
  if (value === undefined)
    return executed && approval.order.instruction._tag !== "Import"
      ? { approval, through, exact: true }
      : undefined;
  const latest = Option.getOrUndefined(decodeApproval(value));
  if (
    !latest ||
    latest.digest !== approval.digest ||
    !validDecision(latest, now) ||
    !sameOrder(latest.order, approval.order) ||
    latest.approvedAt < approval.approvedAt
  )
    return undefined;
  if (latest.approvedAt === approval.approvedAt)
    return sameDecision(latest, approval)
      ? { approval, through, exact: true }
      : undefined;
  return {
    approval,
    through: Math.min(through, latest.approvedAt),
    exact: executed,
    renewal: latest,
  };
}
export type Decision = NonNullable<ReturnType<typeof decisionWindow>>;
type Version = PolicyUse["policyVersion"];
function approvalUse(
  { authority, approvedAt, order }: typeof HandoverApproval.Type,
  { through = approvedAt, executed = true } = {},
) {
  const { operator, target, approval } = order;
  const grants: RequiredGrant[] = [
    {
      action: "Request",
      principal: approval.requester,
      target,
      delegation: undefined,
    },
    { action: "Approve", principal: approval.approver, target },
  ];
  if (executed) grants.push({ action: "Cancel", principal: operator, target });
  return policyUse(authority, approvedAt, through, grants);
}

export const decisionUse = ({ approval, through }: Decision) =>
  approvalUse(approval, { through });

type PolicySpan = { first: number; last: number; grants: GrantFact[] };

// A policy version can occupy just one uninterrupted block of stagings.
// Order blocks by generation, breaking ties by the known approval times.
// At an exact tie only the version that continued into Pause must go last.
function stagedUses(
  imports: readonly Decision[],
  ranges: ReadonlyMap<Version, PolicySpan>,
  pause: Version | undefined,
) {
  const groups = new Map<Version, Decision[]>();
  for (const step of imports) {
    const { policyVersion } = step.approval.authority;
    const orders = groups.get(policyVersion) ?? [];
    orders.push(step);
    groups.set(policyVersion, orders);
  }
  const blocks = [];
  for (const [version, orders] of groups) {
    const span = ranges.get(version);
    if (!span) return;
    let first = Infinity;
    let last = 0;
    for (const { approval } of orders) {
      first = Math.min(first, approval.order.target.generation);
      last = Math.max(last, approval.order.target.generation);
    }
    blocks.push({
      orders,
      first,
      last,
      span,
      continues: version === pause,
    });
  }
  blocks.sort(
    (a, b) =>
      a.first - b.first ||
      a.last - b.last ||
      a.span.first - b.span.first ||
      a.span.last - b.span.last ||
      Number(a.continues) - Number(b.continues),
  );
  const result: PolicyUse[] = [];
  let previous = 0;
  for (const { first, last, orders } of blocks) {
    if (first < previous) return;
    previous = last;
    orders.sort(
      ({ approval: a }, { approval: b }) =>
        a.order.target.generation - b.order.target.generation ||
        a.approvedAt - b.approvedAt,
    );
    for (const order of orders) result.push(decisionUse(order));
  }
  return result;
}

type Timeline = {
  readonly prefix: readonly PolicyUse[];
  readonly windows: readonly JournalWindow[];
  readonly suffix: readonly PolicyUse[];
};

// Within one version put undated admissions first. Between versions,
// use the last boundary whose entire prefix can precede the refresh.
// An earlier boundary can only raise more admission lower bounds. Exact
// approvals constrain both sides even when the journal has no times.
function refreshPosition(
  steps: readonly PolicyUse[],
  start: number,
  refresh: PolicyUse,
  next: Version,
  through: number,
  approvals: ReadonlyMap<Version, PolicySpan>,
) {
  const deadline = Math.min(
    through,
    refresh.through,
    approvals.get(refresh.policyVersion)?.first ?? Infinity,
  );
  let gap = start;
  let earliest = 0;
  for (let i = start; i <= steps.length; i++) {
    const before = steps[i - 1];
    const after = steps[i];
    if (after?.policyVersion === refresh.policyVersion) {
      if (after.from > refresh.from) return i;
    } else if (before?.policyVersion === refresh.policyVersion) return i;
    if (!before) continue;
    earliest = Math.max(
      earliest,
      before.from,
      approvals.get(before.policyVersion)?.last ?? 0,
    );
    if (
      before.policyVersion !== (after?.policyVersion ?? next) &&
      earliest <= deadline
    )
      gap = i;
  }
  return next === refresh.policyVersion ? steps.length : gap;
}

function journalUses(
  { prefix, windows, suffix }: Timeline,
  approvals: ReadonlyMap<Version, PolicySpan>,
) {
  const steps = [...prefix];
  for (const {
    cancellations,
    admission,
    dispatched,
    refresh,
    through,
    after,
  } of windows) {
    const start = steps.length;
    for (const step of cancellations) steps.push(step);
    const dispatcher = admission.at(-1);
    const rollback = dispatcher?.grants.some(
      (grant) => grant.action === "Rollback",
    );
    // Promotions recheck every original grant on dispatch.
    const promotion = dispatched && !rollback;
    const next = after[0]?.policyVersion ?? suffix[0]?.policyVersion;
    if (!next) return;
    if (!promotion) steps.push(...admission);
    if (refresh) {
      const following =
        promotion && dispatcher ? dispatcher.policyVersion : next;
      steps.splice(
        refreshPosition(steps, start, refresh, following, through, approvals),
        0,
        refresh,
      );
    }
    if (promotion) steps.push(...admission);
    if (dispatched && rollback && dispatcher) {
      const before = steps.at(-1);
      if (!before) return;
      const { policyVersion } = before;
      // A retry can use different rules unless a later decision or
      // renewal proves this version still governed the dispatch.
      const last = approvals.get(policyVersion)?.last ?? 0;
      steps.push({
        policyVersion,
        from: 0,
        through,
        grants:
          policyVersion === next || last > through ? dispatcher.grants : [],
      });
    }
    steps.push(...after);
  }
  return [...steps, ...suffix];
}

// Each policy version names a single write of the scoped rules object.
// If two retained uses need the same version, that version must have
// remained current between them.
export type PolicySnapshot = {
  readonly rules: typeof Rules.Type;
  readonly authority: Pick<typeof Authority.Type, "policyVersion">;
};
export function orderedPolicies(
  timeline: Timeline,
  imports: readonly Decision[],
  transitions: readonly Decision[],
  session: PolicySnapshot,
) {
  // The earliest deadline and latest lower bound for each version
  // delimit the period where no other version could have intervened.
  const ranges = new Map<Version, PolicySpan>();
  const record = (step: PolicyUse, from = step.from) => {
    const { policyVersion, grants, through } = step;
    if (from > through) return false;
    const span = ranges.get(policyVersion) ?? {
      first: through,
      last: from,
      grants: [],
    };
    span.first = Math.min(through, span.first);
    span.last = Math.max(from, span.last);
    for (const required of grants)
      span.grants.push({ required, from, through });
    ranges.set(policyVersion, span);
    return true;
  };
  // An order may be approved early. A later renewal can also establish
  // when the policy changed, even if it did not admit another write.
  for (const { approval, renewal } of [...imports, ...transitions]) {
    if (!record(approvalUse(approval))) return false;
    if (renewal && !record(approvalUse(renewal, { executed: false })))
      return false;
  }
  const sequence = journalUses(timeline, ranges);
  if (!sequence) return false;
  const stages = stagedUses(imports, ranges, sequence[0]?.policyVersion);
  if (!stages) return false;
  const versions = new Set<Version>();
  let earliest = 0;
  let previous: Version | undefined;
  for (const step of [...stages, ...sequence]) {
    earliest = Math.max(earliest, step.from);
    if (!record(step, earliest)) return false;
    if (previous === step.policyVersion) continue;
    if (versions.has(step.policyVersion)) return false;
    versions.add(step.policyVersion);
    previous = step.policyVersion;
  }

  // Versions outside the ordered steps are known from exact approval
  // times only. Each of those versions occupied one uninterrupted span.
  const others: PolicySpan[] = [];
  for (const [version, span] of ranges) {
    if (versions.has(version)) continue;
    if (!compatibleGrants(span.grants)) return false;
    others.push(span);
  }
  others.sort((a, b) => a.first - b.first || a.last - b.last);
  let end = 0;
  for (const span of others) {
    if (span.first < end) return false;
    end = span.last;
  }

  // Fit each version as early as possible. If even one use cannot
  // precede the next outside span, every use must follow it. Carry all
  // lower bounds forward before checking grants, including at inspection.
  let since = 0;
  const current = session.authority.policyVersion;
  let index = 0;
  let next = others[index];
  for (const version of versions) {
    const span = ranges.get(version);
    if (!span) return false;
    if (version === current) since = Math.max(since, end);
    while (next && Math.max(since, span.last) > next.first) {
      since = Math.max(since, next.last);
      next = others[++index];
    }
    if (since > span.first) return false;
    const grants = span.grants.map((fact) => ({
      ...fact,
      from: Math.max(fact.from, since),
    }));
    if (!compatibleGrants(grants)) return false;
    if (
      version === current &&
      !grants.every(({ required, from, through }) =>
        possibleGrant(session.rules, required, from, through),
      )
    )
      return false;
    since = Math.max(since, span.last);
  }
  return true;
}

// Only one order can commit Restore. A different digest used for the R2
// write must have no execution record of its own, even a malformed one.
export const hasExecution = (kv: ReadStore, digest: typeof OrderDigest.Type) =>
  kv.get(executionKey(digest)) !== undefined;

export const hasExecutions = (kv: InspectionStore) =>
  Array.from(kv.list({ prefix: executionPrefix, limit: 1 })).length > 0;

// Receipts are keyed by epoch, executions by digest. Check the entire
// execution prefix before attributing a transition to a particular order.
// Only Import can stage more than once. Reject a truncated scan.
export const receiptExecutionLimit = 64;

// Keep the execution index separate from approvals. An unused or
// renewed order alone says nothing about an occupied provider label.
function* executionRows(kv: InspectionStore, limit: number | "all") {
  if (limit !== "all") {
    yield* kv.list({ prefix: executionPrefix, limit: limit + 1 });
    return;
  }
  for (const key of slots(kv, executionPrefix))
    yield [key, kv.get(key)] as const;
}

export function* handoverExecutions(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  limit: number | "all",
) {
  let count = 0;
  for (const [key, value] of executionRows(kv, limit)) {
    const entry = Option.getOrUndefined(decodeApproval(value));
    if (
      count === limit ||
      !entry ||
      key !== executionKey(entry.digest) ||
      entry.order.instruction.scope !== scope ||
      entry.order.target.scope !== scope
    ) {
      yield undefined;
      return;
    }
    yield entry;
    count++;
  }
}

export function executionWindows(
  kv: InspectionStore,
  scope: typeof Scope.Type,
  now: number,
  limit: number | "all",
) {
  const transitions = new Map<typeof HandoverInstruction.Type._tag, Decision>();
  const imports: Decision[] = [];
  const entries = handoverExecutions(kv, scope, limit);
  for (const saved of entries) {
    if (!saved) return;
    const window = decisionWindow(kv, saved, now, saved);
    if (!window) return;
    const { instruction } = saved.order;
    if (instruction._tag === "Import") {
      imports.push(window);
      continue;
    }
    if (transitions.has(instruction._tag)) return undefined;
    transitions.set(instruction._tag, window);
  }
  return { imports, transitions };
}

export function committedApprovals(
  kv: InspectionStore,
  { digest, order }: Pick<CheckedOrder, "digest" | "order">,
  now: number,
) {
  const saved = executionWindows(
    kv,
    order.instruction.scope,
    now,
    receiptExecutionLimit,
  );
  if (!saved) return;
  const { imports, transitions } = saved;
  const execution = transitions.get(order.instruction._tag)?.approval;
  return execution?.digest === digest && sameOrder(execution.order, order)
    ? { execution, transitions, imports }
    : undefined;
}

export const checkedOrder = Effect.fnUntraced(function* (
  { id }: Pick<DurableObjectState, "id">,
  bindings: OrderBindings,
  request: Request,
  party: keyof typeof channels,
) {
  const scope = bindings.HANDOVER;
  if (!Schema.is(Scope)(scope) || scope !== id.name)
    return yield* Effect.fail(deny());
  const digest = request.headers.get("X-Laranja-Order");
  if (!Schema.is(OrderDigest)(digest)) return yield* Effect.fail(deny());
  const orderKey = scope + channels[party].key;
  // Only status v2 pins the raw bytes. Preserve existing replay digests
  // for commands and receipt reads across upgrades.
  const read =
    party === "inspector"
      ? pinnedControl(bindings.CONTROL, orderKey)
      : controlRecord(bindings.CONTROL, orderKey).pipe(
          Effect.map((record) => ({ ...record, bytes: record.text })),
        );
  const record = yield* read;
  const order = yield* decodeOrder(record.text).pipe(Effect.mapError(conflict));
  const { operator, instruction, target, approval } = order;
  if (
    instruction.scope !== scope ||
    target.scope !== scope ||
    (!approval && !operator.startsWith("user:"))
  )
    return yield* Effect.fail(deny());
  // Require the nominated principal and an existing direct grant: the operator's
  // production Admin role or the approver's independent verifier role.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: channels[party].action,
    target,
  });
  const nominee = party === "approver" ? approval?.approver : operator;
  if (
    session.principal !== nominee ||
    !matchesProject(session.rules.policy, target) ||
    session.rules.delegations.some(
      (row) =>
        row.operation === target.operation &&
        (row.agent === operator ||
          ((party === "operator" || party === "approver") &&
            row.agent === approval?.approver)),
    )
  )
    return yield* Effect.fail(deny());
  if (digest !== (yield* sha256(record.bytes).pipe(Effect.mapError(conflict))))
    return yield* Effect.fail(conflict());
  // An inspection copy must have been eligible for the original approval.
  // Import status still accepts orders from before approvals existed.
  if (party === "reader" && record.text !== (yield* canonical(record.text)))
    return yield* Effect.fail(conflict());
  const recheck = Effect.gen(function* () {
    if ((yield* read).version !== record.version)
      return yield* Effect.fail(conflict());
    return yield* current(bindings.CONTROL, session);
  });
  // Only a new Import uses this supplemental pin. Match the exact
  // version read by the command without changing its replay digest.
  const executionDigest = Effect.gen(function* () {
    const raw = yield* controlBytes(bindings.CONTROL, orderKey);
    if (raw.version !== record.version) return yield* Effect.fail(conflict());
    return yield* sha256(raw.bytes).pipe(
      Effect.flatMap(Schema.decodeEffect(OrderDigest)),
      Effect.mapError(conflict),
    );
  });
  return {
    scope,
    digest,
    order,
    text: record.text,
    session,
    recheck,
    executionDigest,
  };
});

function partiesGranted(
  rules: typeof Rules.Type,
  { operator, target, approval }: typeof ApprovedOrder.Type,
  now: number,
) {
  const { requester, approver } = approval;
  const request = grant(rules, requester, "Request", target, now);
  return (
    approver !== requester &&
    approver !== operator &&
    request !== undefined &&
    !request.delegation &&
    grant(rules, approver, "Approve", target, now) !== undefined
  );
}

// The stored approval, while it still covers this exact order and its people.
export function currentApproval(
  kv: ReadStore,
  { digest, order, session: { rules, authority } }: CheckedOrder,
  now: number,
) {
  const saved = Option.getOrUndefined(
    decodeApproval(kv.get(approvalKey(digest))),
  );
  return saved?.digest === digest &&
    sameOrder(saved.order, order) &&
    validDecision(saved, now) &&
    saved.authority.policyVersion === authority.policyVersion &&
    now < saved.authority.expires &&
    partiesGranted(rules, saved.order, now)
    ? saved
    : undefined;
}

// The operator's order with its approval already checked. Every later recheck
// covers the order, the operator, the requester and the approver together, and
// returns the approval that admits the next write.
export const approvedOrder = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id"> & {
    readonly storage: { readonly kv: InspectionStore };
  },
  bindings: OrderBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "operator");
  const requireApproval = (now: number) => {
    const approval = currentApproval(ctx.storage.kv, checked, now);
    if (!approval) return Effect.fail(deny());
    return retainedDecisions(
      ctx.storage.kv,
      approval.digest,
      approval.order,
      now,
      checked.session,
      approval,
    )
      ? Effect.succeed(approval)
      : Effect.fail(conflict());
  };
  const approval = yield* requireApproval(yield* Clock.currentTimeMillis);
  const { scope, digest, order, recheck, session } = checked;
  const clock = yield* Clock.Clock;
  // R2 reads finish outside SQLite. Recheck the same signed authority,
  // approval and all three grants synchronously at the point of mutation.
  const admission = Effect.gen(function* () {
    const since = yield* recheck;
    const approval = yield* requireApproval(since);
    const validNow = () => {
      const now = authorityTime(
        session,
        clock.currentTimeMillisUnsafe(),
        since,
      );
      if (now === undefined) return false;
      const latest = currentApproval(ctx.storage.kv, checked, now);
      return latest !== undefined && sameDecision(approval, latest);
    };
    return { approval, validNow };
  });
  return {
    scope,
    digest,
    instruction: order.instruction,
    target: order.target,
    session,
    approval,
    recheck: admission,
    executionDigest: checked.executionDigest,
  };
});

const decodeAttempts = Schema.decodeUnknownOption(ReopeningAttempts, strict);

export function retainedReopenings(kv: ReadStore) {
  const close = readClose(kv);
  if (close === null) return;
  const confirmed = kv.get(reopeningKey);
  const attempts = kv.get(reopeningAttemptsKey);
  let winner: Approval | undefined;
  let rows = attempts;
  if (confirmed !== undefined) {
    const record = readConfirmation(confirmed, close);
    if (!record || attempts !== undefined) return;
    if (!("winner" in record)) return [record];
    winner = record.winner;
    rows = record.history;
  }
  if (rows === undefined) return [];
  const saved = Option.getOrUndefined(decodeAttempts(rows));
  const source = kv.get("migration:source");
  return saved?.fence &&
    (!close?.fence || saved.fence === close.fence) &&
    saved.approvals.length &&
    (!winner || saved.approvals.some((row) => sameDecision(row, winner))) &&
    Schema.is(ImportSource)(source) &&
    saved.fence !== source.version
    ? saved.approvals
    : undefined;
}

type Approval = typeof HandoverApproval.Type;
const sameInstruction = Schema.toEquivalence(HandoverInstruction);
const sameTarget = Schema.toEquivalence(Target);

const follows = (prior: Approval, next: Approval) =>
  sameDecision(prior, next) ||
  (prior.digest === next.digest &&
    sameOrder(prior.order, next.order) &&
    prior.approvedAt < next.approvedAt);

// Only restored journals from earlier writers need the bounded fallback.
// Include the final Restore slot of a legacy 64-execution active history.
function closingOrder(kv: InspectionStore, scope: typeof Scope.Type) {
  const close = readClose(kv);
  if (close === null) return;
  if (close) {
    const step = executedBy(kv, close.digest);
    return step?.digest === close.digest ? step : undefined;
  }
  let found: Approval | undefined;
  for (const step of handoverExecutions(kv, scope, receiptExecutionLimit + 1)) {
    if (!step) return;
    if (step.order.instruction._tag !== "Restore") continue;
    if (found) return;
    found = step;
  }
  return found;
}

function restoreHistory(kv: InspectionStore, order: Approval["order"]) {
  const { instruction, target } = order;
  if (instruction._tag !== "Restore")
    return { records: [], closing: undefined };
  const records = retainedReopenings(kv);
  if (!records) return;
  const gate = currentHandover(kv);
  if (gate?.writer !== "pilot" || gate.epoch === 1)
    return records.length || kv.get(restoreOrderKey) !== undefined
      ? undefined
      : { records, closing: undefined };
  const closing = closingOrder(kv, instruction.scope);
  if (
    !closing ||
    gate.scope !== instruction.scope ||
    gate.epoch !== instruction.epoch + 1 ||
    !sameInstruction(closing.order.instruction, instruction) ||
    !sameTarget(closing.order.target, target)
  )
    return;
  return { records, closing };
}

// Shared by inspection and admission. Evaluate the original sequence
// before grouping attempts by order for the renewal checks.
export function attemptOrder(
  kv: ReadStore,
  execution: Approval,
  earliest: number,
) {
  // A renewed approval can change time, and a backup can have a different
  // order. One digest must always identify the same complete order.
  // Each known renewal ended its predecessor's window, even when both
  // have since been replaced. Keep the earliest feasible use per digest.
  const orders = new Map([
    [execution.digest, { approval: execution, earliest }],
  ]);
  return (approval: Approval, through: number) => {
    earliest = Math.max(earliest, approval.approvedAt);
    if (earliest > through) return false;
    const { digest, order } = approval;
    const previous = orders.get(digest);
    if (previous) {
      const prior = previous.approval;
      if (
        !sameOrder(prior.order, order) ||
        (approval.approvedAt === prior.approvedAt
          ? !sameDecision(approval, prior)
          : approval.approvedAt < previous.earliest)
      )
        return false;
    } else if (
      hasExecution(kv, digest) ||
      !sameInstruction(order.instruction, execution.order.instruction) ||
      !sameTarget(order.target, execution.order.target)
    )
      return false;
    orders.set(digest, { approval, earliest });
    return true;
  };
}

// Replay every retained decision before either closing or reopening.
// Earlier writers may lack signed approvals for Pause and Activate,
// but the gate receipts and application journal must still agree.
export function reopeningSequence(
  kv: InspectionStore,
  closing: Approval,
  now: number,
) {
  const { target } = closing.order;
  const source = Option.getOrUndefined(
    decodeSource(kv.get("migration:source")),
  );
  const history = transitionReceipts(kv, target.scope);
  if (
    !history ||
    !source ||
    !sameTarget(target, history.applied) ||
    !idlePointer(kv, target.scope)
  )
    return;
  const saved = executionWindows(kv, target.scope, now, "all");
  const audit =
    saved && inspectTransfer(kv, source, history, saved, now, "restore");
  if (!saved || !audit) return;
  const committed = saved.transitions.get("Restore");
  if (committed && !sameDecision(closing, committed.approval)) return;
  const window = committed ?? decisionWindow(kv, closing, now, closing);
  const gates = audit.gates.filter((gate) => gate !== committed);
  const earliest = Math.max(
    closing.approvedAt,
    audit.earliest,
    audit.times.restoreAfter,
  );
  if (!window || earliest > window.through) return;
  const ordered = attemptOrder(kv, closing, earliest);
  const decisions: Decision[] = [...gates, window];
  const uses: PolicyUse[] = [{ ...decisionUse(window), from: earliest }];
  return {
    append(row: Approval) {
      // Missing approvals can be restaged but cannot extend a past attempt.
      const saved = kv.get(approvalKey(row.digest));
      const decision =
        saved === undefined
          ? { approval: row, through: row.authority.expires - 1, exact: true }
          : decisionWindow(kv, row, now, closing);
      if (!decision || !ordered(row, decision.through)) return false;
      decisions.push(decision);
      uses.push(decisionUse(decision));
      return true;
    },
    valid(session: PolicySnapshot) {
      return orderedPolicies(
        {
          prefix: gates.map(decisionUse),
          windows: audit.times.windows,
          suffix: [...uses, policyUse(session.authority, now)],
        },
        saved.imports,
        decisions,
        session,
      );
    },
  };
}

// Confirmation clears the entire attempts record, including backup orders.
// Compare each digest's execution, attempts in write order and latest
// approval before allowing either a renewal or a transition.
function retainedDecisions(
  kv: InspectionStore,
  digest: Approval["digest"],
  order: Approval["order"],
  now: number,
  session: PolicySnapshot,
  prospective?: Approval,
) {
  const history = restoreHistory(kv, order);
  if (!history) return;
  const { records, closing } = history;
  const attempts = new Map<Approval["digest"], Approval[]>([[digest, []]]);
  if (closing) attempts.set(closing.digest, []);
  const ordered = closing && reopeningSequence(kv, closing, now);
  if (closing && !ordered) return;
  for (const row of records) {
    if (!ordered?.append(row)) return;
    const steps = attempts.get(row.digest) ?? [];
    const previous = steps.at(-1);
    if (previous && previous.approvedAt >= row.approvedAt) return;
    steps.push(row);
    attempts.set(row.digest, steps);
  }

  // A new backup is still unused at admission. Include it before recording
  // its first stamp. Exact retries keep their original place in the sequence.
  if (
    ordered &&
    prospective &&
    kv.get(reopeningKey) === undefined &&
    !records.some((row) => sameDecision(row, prospective)) &&
    !ordered.append(prospective)
  )
    return;
  if (ordered && !ordered.valid(session)) return;
  let selected;
  let executed = false;
  for (const [id, steps] of attempts) {
    const execution = kv.get(executionKey(id));
    let last = Option.getOrUndefined(decodeApproval(execution));
    if (execution !== undefined) {
      if (
        executed ||
        !last ||
        last.digest !== id ||
        !decisionWindow(kv, last, now, last) ||
        (order.instruction._tag === "Restore" && closing?.digest !== id)
      )
        return;
      executed = true;
    }
    for (const step of steps) {
      if (!validDecision(step, now) || (last && !follows(last, step))) return;
      last = step;
    }
    const value = kv.get(approvalKey(id));
    const latest = Option.getOrUndefined(decodeApproval(value));
    // Unused approvals can be replaced. The execution window above requires
    // an independent approval for every signed Import, even after supersession.
    if (
      last &&
      value !== undefined &&
      (!latest || !validDecision(latest, now) || !follows(last, latest))
    )
      return;
    if (id === digest) {
      const matching =
        latest?.digest === id && sameOrder(latest.order, order)
          ? latest
          : undefined;
      selected = { latest: matching, prior: matching ?? last };
    }
  }
  return selected;
}

const ReopeningEvidence = Schema.Struct({
  close: Schema.UndefinedOr(StoredClose),
  confirmed: Schema.UndefinedOr(StoredConfirmation),
  attempts: Schema.UndefinedOr(ReopeningAttempts),
});
const decodeReopening = Schema.decodeUnknownOption(ReopeningEvidence, strict);
const sameReopening = Schema.toEquivalence(ReopeningEvidence);
export const reopeningEvidence = (kv: ReadStore) =>
  Option.getOrUndefined(
    decodeReopening({
      close: kv.get(restoreOrderKey),
      confirmed: kv.get(reopeningKey),
      attempts: kv.get(reopeningAttemptsKey),
    }),
  );

// An exact retry is read-only. A replacement must follow the retained
// approval and any decision that already admitted a transition.
export const recordApproval = Effect.fnUntraced(function* (
  storage: DurableObjectState["storage"],
  {
    digest,
    order,
    text,
    session,
    recheck,
  }: Effect.Success<ReturnType<typeof checkedOrder>>,
  evidence: typeof ReopeningEvidence.Type | undefined,
) {
  if (
    !Schema.is(ApprovedOrder)(order) ||
    session.principal !== order.approval.approver
  )
    return deny();
  // Reject a repeated key, which could show the approver a different order.
  if (text !== (yield* canonical(text))) return conflict();
  const since = yield* recheck;
  const clock = yield* Clock.Clock;
  const { authority, principal } = session;
  const refused = storage.transactionSync(() => {
    const { kv } = storage;
    if (order.instruction._tag === "Restore") {
      // Compare the retained records again after the R2 and authority checks.
      const saved = reopeningEvidence(kv);
      if (!saved || !evidence || !sameReopening(evidence, saved))
        return conflict();
    }
    const retained = retainedDecisions(kv, digest, order, since, session);
    if (!retained) return conflict();
    const now = authorityTime(session, clock.currentTimeMillisUnsafe(), since);
    if (now === undefined || !partiesGranted(session.rules, order, now))
      return deny();
    const { latest, prior } = retained;
    const next = HandoverApproval.make({
      digest,
      order,
      authority,
      approvedAt: now,
    });
    if (prior && !follows(prior, next)) return conflict();
    if (!latest || !sameDecision(latest, next))
      kv.put(approvalKey(digest), next);
    return undefined;
  });
  if (refused) return refused;
  return Response.json(
    ApprovalReceipt.make({
      order: digest,
      step: order.instruction._tag,
      approver: principal,
      expires: authority.expires,
    }),
    { headers: { "Cache-Control": "no-store" } },
  );
});
