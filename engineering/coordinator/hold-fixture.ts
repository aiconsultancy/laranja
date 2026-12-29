import { Clock, Effect, Option, Schema } from "effect";

import { Principal } from "../../src/hosts/access.ts";
import { Deployment, approval } from "../../src/hosts/platform-receipts.ts";
import { authorize, controlRecord, current, deny } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment, inFlight } from "./environment.ts";
import { recoveryHoldKey } from "./host.ts";
import { Authority, started } from "./journal.ts";
import { checkWriter } from "./migration.ts";
import { Expiry, grant } from "./permissions.ts";
import { TrustedHost as Host } from "./trusted-fixture.ts";
import { execution } from "./worker.ts";
export { TrialProvider } from "./trusted-fixture.ts";

// The independent operator stages the exact affected deployment and release.
// No caller-supplied incident facts, no recovery execution or release command.
const Order = Schema.Struct({
  target: Target,
  deployment: Deployment.fields.id,
  approval,
  operator: Principal,
  policyVersion: Authority.fields.policyVersion,
  expires: Expiry,
});
const Record = Schema.Struct({
  order: Order,
  actor: Principal,
  authority: Authority,
  recordedAt: Schema.Natural,
});
const strict = { onExcessProperty: "error" } as const;
const same = Schema.toEquivalence(Target);
const sameOrder = Schema.toEquivalence(Order);
const read = Schema.decodeUnknownOption(Record, strict);

const stop = Effect.fnUntraced(function* (host: Host, request: Request) {
  const { ctx, bindings } = host;
  const { storage, id } = ctx;
  const { kv } = storage;
  const scope = id.name;
  if (!scope || request.method !== "POST") return deny();
  const key = scope + "/recovery-hold";
  const staged = yield* controlRecord(bindings.CONTROL, key);
  const raw = yield* Effect.tryPromise({
    try: () => request.arrayBuffer(),
    catch: () => deny(),
  });
  const expected = new TextEncoder().encode(staged.text);
  const bytes = new Uint8Array(raw);
  if (
    bytes.length !== expected.length ||
    !expected.every((byte, i) => bytes[i] === byte)
  )
    return deny();
  const order = yield* Schema.decodeEffect(Schema.fromJsonString(Order))(
    staged.text,
    strict,
  ).pipe(Effect.mapError(() => deny()));
  const { target, operator, policyVersion } = order;
  if (target.scope !== scope || !scope.endsWith("/production")) return deny();
  // Reuse the direct human production Admin check. This does not roll back.
  const session = yield* authorize(bindings.CONTROL, request, {
    action: "Rollback",
    target,
  });
  const { principal: actor, authority, rules } = session;
  if (actor !== operator || authority.policyVersion !== policyVersion)
    return deny();
  yield* checkWriter(kv, bindings, request, target.scope);
  const clock = yield* Clock.Clock;
  if ((yield* controlRecord(bindings.CONTROL, key)).version !== staged.version)
    return deny();
  const checkedAt = yield* current(bindings.CONTROL, session);
  return storage.transactionSync(() => {
    const saved = kv.get(recoveryHoldKey);
    const previous = read(saved);
    const applied = Schema.decodeUnknownOption(
      Target,
      strict,
    )(kv.get("applied"));
    const state = Schema.decodeUnknownOption(
      Environment.definition.state,
      strict,
    )(kv.get("state"));
    if (
      Option.isNone(state) ||
      Option.isNone(applied) ||
      !same(target, applied.value) ||
      state.value.staticScope !== scope ||
      state.value.generation !== target.generation ||
      // A failure retains the older healthy release. An undispatched
      // successor also leaves this applied target in place.
      (inFlight(state.value) && !same(target, execution(state.value))) ||
      kv.get("dispatch") !== true ||
      kv.get("pending") !== undefined ||
      !started(kv, target)
    )
      return deny(409);
    const recordedAt = clock.currentTimeMillisUnsafe();
    if (
      !(
        recordedAt >= checkedAt &&
        recordedAt < authority.expires &&
        recordedAt < order.expires
      ) ||
      !grant(rules, actor, "Rollback", target, recordedAt)
    )
      return deny();
    if (saved !== undefined) {
      if (
        Option.isNone(previous) ||
        !sameOrder(previous.value.order, order) ||
        previous.value.actor !== actor ||
        previous.value.authority.policyVersion !== policyVersion ||
        previous.value.authority.delegation !== undefined ||
        previous.value.recordedAt >= previous.value.authority.expires ||
        previous.value.recordedAt >= order.expires ||
        previous.value.recordedAt > recordedAt
      )
        return deny(409);
      return Response.json(previous.value, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    const record = Record.make({ order, actor, authority, recordedAt });
    kv.put(recoveryHoldKey, record);
    const result = read(kv.get(recoveryHoldKey));
    if (
      Option.isNone(result) ||
      !Schema.toEquivalence(Record)(record, result.value)
    )
      return deny(503);
    return Response.json(result.value, {
      headers: { "Cache-Control": "no-store" },
    });
  });
});

export class TrustedHost extends Host {
  override fetch(request: Request) {
    if (new URL(request.url).pathname !== "/_hold") return super.fetch(request);
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        stop(this, request).pipe(Effect.orElseSucceed((error) => error)),
      ),
    );
  }
}
