import type { DurableObjectState, R2Bucket } from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import {
  authorize,
  controlBytes,
  controlRecord,
  current,
  deny,
  pinnedControl,
} from "./authority.ts";
import { Scope } from "./environment.ts";
import { OrderDigest } from "./handover-order.ts";
import { type ApprovedOrder, Order } from "./handover-records.ts";
import { grant, directHandover, type Rules } from "./permissions.ts";
import { sha256 } from "./proof.ts";

export interface OrderBindings {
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

const conflict = () => deny(409);
const strict = { onExcessProperty: "error" } as const;
const decodeOrder = Schema.decodeEffect(Schema.fromJsonString(Order), strict);
const Json = Schema.fromJsonString(Schema.Unknown);
export const canonical = (text: string) =>
  Schema.decodeEffect(Json)(text).pipe(
    Effect.flatMap(Schema.encodeEffect(Json)),
    Effect.mapError(conflict),
  );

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
    !directHandover(session.rules, operator, target) ||
    !directHandover(session.rules, session.principal, target)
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

// An approval authorises a future request. The operator authenticates
// that request by submitting its exact digest. Preserve the older
// three-person nomination format only for all-human orders.
export function independentParties({
  operator,
  approval: { requester, approver },
}: typeof ApprovedOrder.Type) {
  return (
    approver !== requester &&
    approver !== operator &&
    (requester === operator ||
      [operator, requester, approver].every((who) => who.startsWith("user:")))
  );
}

export function partiesGranted(
  rules: typeof Rules.Type,
  order: typeof ApprovedOrder.Type,
  now: number,
) {
  const {
    target,
    approval: { requester, approver },
  } = order;
  const request = grant(rules, requester, "Request", target, now);
  return (
    independentParties(order) &&
    directHandover(rules, approver, target) &&
    request !== undefined &&
    !request.delegation &&
    grant(rules, approver, "Approve", target, now) !== undefined
  );
}
