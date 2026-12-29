import type {
  DurableObjectState,
  R2Bucket,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { Principal } from "../../src/release/index.ts";
import {
  authorize,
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
import { HandoverInstruction, type InspectionStore } from "./handover.ts";
import { Authority } from "./journal.ts";
import {
  grant,
  compatibleGrants,
  possibleGrant,
  type GrantFact,
  type RequiredGrant,
  type Rules,
} from "./permissions.ts";
import { sha256 } from "./proof.ts";

const ApprovedOrder = Schema.Struct({
  operator: Principal,
  instruction: HandoverInstruction,
  target: Target,
  approval: Schema.Struct({ requester: Principal, approver: Principal }),
});
// An order issued before approvals existed can still be decoded, so its Import
// can be inspected. No stored approval can match it, so it can never execute.
const Order = Schema.Struct({
  ...ApprovedOrder.fields,
  approval: Schema.optionalKey(ApprovedOrder.fields.approval),
});
export const HandoverApproval = Schema.Struct({
  digest: OrderDigest,
  order: ApprovedOrder,
  authority: Authority,
  approvedAt: Schema.Natural,
});

interface OrderBindings {
  readonly CONTROL: R2Bucket;
  readonly HANDOVER?: string;
}
// Inspect with the existing direct Admin grant that also checks the bound
// production project. No release command is issued.
const channels = {
  operator: { key: "/handover", action: "Cancel" },
  approver: { key: "/handover", action: "Approve" },
  reader: { key: "/handover-receipt", action: "Rollback" },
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
const sameOrder = Schema.toEquivalence(Order);
const Json = Schema.fromJsonString(Schema.Unknown);
const canonical = (text: string) =>
  Schema.decodeEffect(Json)(text).pipe(
    Effect.flatMap(Schema.encodeEffect(Json)),
    Effect.mapError(conflict),
  );
const human = (id: typeof Principal.Type) => id.startsWith("user:");
export const approvalKey = (digest: typeof OrderDigest.Type) =>
  "handover:approval:" + digest;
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
    human(operator) &&
    human(requester) &&
    human(approver) &&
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
  if (value === undefined)
    return executed ? { approval, through, exact: true } : undefined;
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
    const generations = orders.map(
      ({ approval }) => approval.order.target.generation,
    );
    blocks.push({
      orders,
      first: Math.min(...generations),
      last: Math.max(...generations),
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
    result.push(...orders.map(decisionUse));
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
export function orderedPolicies(
  timeline: Timeline,
  imports: readonly Decision[],
  transitions: readonly Decision[],
  session: CheckedOrder["session"],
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

// Receipts are keyed by epoch, executions by digest. Check the entire
// execution prefix before attributing a transition to a particular order.
// Only Import can stage more than once. Reject a truncated scan.
const inspectionLimit = 64;

export function committedApprovals(
  kv: InspectionStore,
  { digest, order }: Pick<CheckedOrder, "digest" | "order">,
  now: number,
) {
  const transitions = new Map<typeof HandoverInstruction.Type._tag, Decision>();
  const imports: Decision[] = [];
  const entries = kv.list({
    prefix: executionPrefix,
    limit: inspectionLimit + 1,
  });
  let count = 0;
  for (const [key, value] of entries) {
    if (++count > inspectionLimit) return undefined;
    const saved = Option.getOrUndefined(decodeApproval(value));
    if (!saved || key !== executionKey(saved.digest)) return undefined;
    const window = decisionWindow(kv, saved, now, saved);
    if (!window) return undefined;
    const { instruction, target } = saved.order;
    if (
      instruction.scope !== order.instruction.scope ||
      target.scope !== instruction.scope
    )
      return undefined;
    if (instruction._tag === "Import") {
      imports.push(window);
      continue;
    }
    if (transitions.has(instruction._tag)) return undefined;
    transitions.set(instruction._tag, window);
  }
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
  const record = yield* controlRecord(bindings.CONTROL, orderKey);
  const order = yield* decodeOrder(record.text).pipe(Effect.mapError(conflict));
  const { operator, instruction, target, approval } = order;
  if (instruction.scope !== scope || target.scope !== scope || !human(operator))
    return yield* Effect.fail(deny());
  // Require the nominated human and an existing direct grant: the operator's
  // production Admin role or the approver's independent verifier role.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: channels[party].action,
    target,
  });
  const nominee = party === "approver" ? approval?.approver : operator;
  if (session.principal !== nominee) return yield* Effect.fail(deny());
  if (digest !== (yield* sha256(record.text).pipe(Effect.mapError(conflict))))
    return yield* Effect.fail(conflict());
  // An inspection copy must have been eligible for the original approval.
  // Import status still accepts orders from before approvals existed.
  if (party === "reader" && record.text !== (yield* canonical(record.text)))
    return yield* Effect.fail(conflict());
  const recheck = Effect.gen(function* () {
    if (
      (yield* controlRecord(bindings.CONTROL, orderKey)).version !==
      record.version
    )
      return yield* Effect.fail(conflict());
    return yield* current(bindings.CONTROL, session);
  });
  return { scope, digest, order, text: record.text, session, recheck };
});

function partiesGranted(
  rules: typeof Rules.Type,
  { operator, target, approval }: typeof ApprovedOrder.Type,
  now: number,
) {
  const { requester, approver } = approval;
  const request = grant(rules, requester, "Request", target, now);
  return (
    human(requester) &&
    human(approver) &&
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
    !saved.authority.delegation &&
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
    readonly storage: { readonly kv: ReadStore };
  },
  bindings: OrderBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "operator");
  const requireApproval = (now: number) => {
    const approval = currentApproval(ctx.storage.kv, checked, now);
    return approval ? Effect.succeed(approval) : Effect.fail(deny());
  };
  yield* requireApproval(yield* Clock.currentTimeMillis);
  const { scope, digest, order, recheck } = checked;
  return {
    scope,
    digest,
    instruction: order.instruction,
    target: order.target,
    recheck: recheck.pipe(Effect.flatMap(requireApproval)),
  };
});

// Records the caller's own decision and nothing else. A repeat replaces the
// record, so its time and authority always describe the same decision.
export const approveOrder = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id"> & {
    readonly storage: { readonly kv: Pick<SyncKvStorage, "put"> };
  },
  bindings: OrderBindings,
  request: Request,
) {
  const { digest, order, text, session, recheck } = yield* checkedOrder(
    ctx,
    bindings,
    request,
    "approver",
  );
  if (!Schema.is(ApprovedOrder)(order)) return deny();
  // Reject a repeated key, which could show the approver a different order.
  if (text !== (yield* canonical(text))) return conflict();
  const now = yield* recheck;
  if (!partiesGranted(session.rules, order, now)) return deny();
  const { authority, principal } = session;
  ctx.storage.kv.put(
    approvalKey(digest),
    HandoverApproval.make({
      digest,
      order,
      authority,
      approvedAt: now,
    }),
  );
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
