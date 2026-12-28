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
  type Session,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import { ApprovalReceipt, OrderDigest } from "./handover-order.ts";
import { HandoverInstruction } from "./handover.ts";
import { Authority } from "./journal.ts";
import { grant, type Rules } from "./permissions.ts";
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
type Party = "operator" | "approver";
type CheckedOrder = {
  readonly digest: typeof OrderDigest.Type;
  readonly order: typeof Order.Type;
  readonly session: Pick<Session, "rules" | "authority">;
};
type ReadStore = { readonly get: (key: string) => unknown };

const conflict = () => deny(409);
const strict = { onExcessProperty: "error" } as const;
const decodeOrder = Schema.decodeEffect(Schema.fromJsonString(Order), strict);
const decodeApproval = Schema.decodeUnknownOption(HandoverApproval, strict);
const sameOrder = Schema.toEquivalence(Order);
const human = (id: typeof Principal.Type) => id.startsWith("user:");
export const approvalKey = (digest: typeof OrderDigest.Type) =>
  "handover:approval:" + digest;

export const checkedOrder = Effect.fnUntraced(function* (
  { id }: Pick<DurableObjectState, "id">,
  bindings: OrderBindings,
  request: Request,
  party: Party,
) {
  const scope = bindings.HANDOVER;
  if (!Schema.is(Scope)(scope) || scope !== id.name)
    return yield* Effect.fail(deny());
  const digest = request.headers.get("X-Laranja-Order");
  if (!Schema.is(OrderDigest)(digest)) return yield* Effect.fail(deny());
  const orderKey = scope + "/handover";
  const record = yield* controlRecord(bindings.CONTROL, orderKey);
  const order = yield* decodeOrder(record.text).pipe(Effect.mapError(conflict));
  const { operator, instruction, target, approval } = order;
  if (instruction.scope !== scope || target.scope !== scope || !human(operator))
    return yield* Effect.fail(deny());
  // Require the nominated human and an existing direct grant: the operator's
  // production Admin role or the approver's independent verifier role.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: party === "operator" ? "Cancel" : "Approve",
    target,
  });
  const nominee = party === "operator" ? operator : approval?.approver;
  if (session.principal !== nominee) return yield* Effect.fail(deny());
  if (digest !== (yield* sha256(record.text).pipe(Effect.mapError(conflict))))
    return yield* Effect.fail(conflict());
  const recheck = Effect.gen(function* () {
    if (
      (yield* controlRecord(bindings.CONTROL, orderKey)).version !==
      record.version
    )
      return yield* Effect.fail(conflict());
    return yield* current(bindings.CONTROL, session);
  });
  return { scope, digest, order, session, recheck };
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

// Returns undefined when no approval exists and null when one is unusable.
function savedApproval(
  kv: ReadStore,
  { digest, order }: Pick<CheckedOrder, "digest" | "order">,
) {
  const saved = kv.get(approvalKey(digest));
  if (saved === undefined) return undefined;
  const approval = Option.getOrNull(decodeApproval(saved));
  return approval?.digest === digest &&
    sameOrder(approval.order, order) &&
    !approval.authority.delegation
    ? approval
    : null;
}

export function isApproved(
  kv: ReadStore,
  { digest, order, session: { rules, authority } }: CheckedOrder,
  now: number,
) {
  const saved = savedApproval(kv, { digest, order });
  return (
    !!saved &&
    saved.authority.policyVersion === authority.policyVersion &&
    now < saved.authority.expires &&
    partiesGranted(rules, saved.order, now)
  );
}

// The operator's order with its approval already checked. Every later recheck
// covers the order, the operator, the requester and the approver together.
export const approvedOrder = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id"> & {
    readonly storage: { readonly kv: ReadStore };
  },
  bindings: OrderBindings,
  request: Request,
) {
  const checked = yield* checkedOrder(ctx, bindings, request, "operator");
  const requireApproval = (now: number) =>
    isApproved(ctx.storage.kv, checked, now)
      ? Effect.void
      : Effect.fail(deny());
  yield* requireApproval(yield* Clock.currentTimeMillis);
  const { scope, order, recheck } = checked;
  return {
    scope,
    instruction: order.instruction,
    target: order.target,
    recheck: recheck.pipe(Effect.flatMap(requireApproval)),
  };
});

// Records the caller's own decision and nothing else. A repeat keeps the first
// approval time and renews the authority for the same order and approver.
export const approveOrder = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id"> & {
    readonly storage: { readonly kv: Pick<SyncKvStorage, "get" | "put"> };
  },
  bindings: OrderBindings,
  request: Request,
) {
  const { digest, order, session, recheck } = yield* checkedOrder(
    ctx,
    bindings,
    request,
    "approver",
  );
  if (!Schema.is(ApprovedOrder)(order)) return deny();
  const { kv } = ctx.storage;
  const prior = savedApproval(kv, { digest, order });
  if (prior === null) return conflict();
  const now = yield* recheck;
  if (!partiesGranted(session.rules, order, now)) return deny();
  const { authority, principal } = session;
  kv.put(
    approvalKey(digest),
    HandoverApproval.make({
      digest,
      order,
      authority,
      approvedAt: prior?.approvedAt ?? now,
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
