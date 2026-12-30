import type { DurableObjectState } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { Policy, Principal } from "../../src/hosts/access.ts";
import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { pinnedControl, deny } from "./authority.ts";
import { Scope } from "./environment.ts";
import { canonical, checkedOrder } from "./handover-access.ts";
import { OrderDigest } from "./handover-order.ts";
import { Order } from "./handover-records.ts";
import { authenticatedActor } from "./identity.ts";
import { Authority } from "./journal.ts";
import { Expiry } from "./permissions.ts";
import { sha256 } from "./proof.ts";

// An alternative to the normal rules, never an addition to them. No team,
// delegation, writer, approver, observer or runner can be assigned here.
const InspectionWindow = Schema.Struct({
  kind: Schema.Literal("InspectImport"),
  scope: Scope,
  order: OrderDigest,
  principal: Principal,
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  starts: Expiry,
  expires: Expiry,
}).check(
  Schema.makeFilter(
    (w) =>
      Schema.is(ProductionEnvironment)(w.scope) &&
      w.starts < w.expires &&
      w.expires - w.starts <= 600_000,
  ),
);

const strict = { onExcessProperty: "error" } as const;
const windowFrom = Schema.decodeUnknownOption(
  Schema.fromJsonString(InspectionWindow),
  strict,
);
const orderFrom = Schema.decodeEffect(Schema.fromJsonString(Order), strict);
const refused = () => deny();

// Only the status handler consumes this result. In particular no command
// session or approval can be constructed from the inspector's Access token.
export const inspectionOrder = Effect.fnUntraced(function* (
  ctx: Pick<DurableObjectState, "id">,
  bindings: Parameters<typeof checkedOrder>[1],
  request: Request,
) {
  const { HANDOVER: scope, CONTROL: bucket } = bindings;
  if (!Schema.is(Scope)(scope) || scope !== ctx.id.name)
    return yield* Effect.fail(deny());
  const started = yield* Clock.currentTimeMillis;
  const key = scope + "/rules";
  const rules = yield* pinnedControl(bucket, key);
  const decoded = windowFrom(rules.text);
  // Ordinary rules require the nominated operator and direct Admin grant.
  // Unsigned legacy orders retain their original human operator.
  if (Option.isNone(decoded)) {
    const { order, digest, recheck, session } = yield* checkedOrder(
      ctx,
      bindings,
      request,
      "inspector",
    );
    return {
      order,
      inspectionDigest: digest,
      policy: session,
      recheck: Effect.asVoid(recheck),
    };
  }
  const window = decoded.value;
  if (
    rules.text !==
      (yield* Schema.encodeEffect(Schema.fromJsonString(InspectionWindow))(
        window,
      ).pipe(Effect.mapError(refused))) ||
    window.scope !== scope ||
    request.headers.get("X-Laranja-Order") !== window.order ||
    started < window.starts ||
    started >= window.expires
  )
    return yield* Effect.fail(deny());
  const caller = yield* authenticatedActor(
    {
      issuer: window.issuer,
      audience: window.audience,
      members: [],
      grants: [],
    },
    request,
  );
  if (caller.principal !== window.principal || !caller.sessionActiveAt(started))
    return yield* Effect.fail(deny());
  const handover = scope + "/handover";
  const record = yield* pinnedControl(bucket, handover);
  if (
    (yield* sha256(record.bytes).pipe(Effect.mapError(refused))) !==
    window.order
  )
    return yield* Effect.fail(deny(409));
  const order = yield* orderFrom(record.text).pipe(Effect.mapError(refused));
  if (order.approval && record.text !== (yield* canonical(record.text)))
    return yield* Effect.fail(deny(409));
  if (
    (!order.approval && !order.operator.startsWith("user:")) ||
    order.instruction._tag !== "Import" ||
    order.instruction.scope !== scope ||
    order.target.scope !== scope
  )
    return yield* Effect.fail(deny());
  const recheck = Effect.gen(function* () {
    const saved = yield* pinnedControl(bucket, handover);
    const current = yield* pinnedControl(bucket, key);
    const now = yield* Clock.currentTimeMillis;
    if (
      saved.version !== record.version ||
      current.version !== rules.version ||
      now < started ||
      now >= window.expires ||
      !caller.sessionActiveAt(now)
    )
      return yield* Effect.fail(deny());
  });
  const policyVersion = yield* Schema.decodeEffect(
    Authority.fields.policyVersion,
  )(rules.version).pipe(Effect.mapError(refused));
  return {
    order,
    inspectionDigest: window.order,
    recheck,
    policy: { authority: { policyVersion }, rules: undefined },
  };
});
