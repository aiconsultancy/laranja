import type { Fetcher } from "@cloudflare/workers-types";
import { Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { authorize, current, deny, policyUse } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment, inFlight } from "./environment.ts";
import { orderedPolicies } from "./handover-approval.ts";
import { recoveryClock } from "./hold-clock.ts";
import {
  decisionKey,
  dispatchKey,
  reconciliationKey,
  type GatewayReservation,
  RecoveryQuery,
  Consent,
  DispatchRequest,
  DispatchReceipt,
  HoldRecord,
  Order,
  GatewayDecision,
} from "./hold-contract.ts";
import {
  freshApplicationWriter,
  gatewayReservation,
  replayHeldApplication,
} from "./hold-gateway.ts";
import {
  applicationCheckpoint,
  canonicalControl,
  heldApplicationTime,
  recoveryStatus,
  recordRecovery,
  type RetainedIncident,
  verifyConfirmation,
  verifyIncident,
} from "./hold-reconcile.ts";
import { recoveryHoldKey } from "./host.ts";
import { started } from "./journal.ts";
import { checkWriter, hasImport } from "./migration.ts";
import { grant, Expiry, type Rules } from "./permissions.ts";
import { TrustedHost as Host } from "./trusted-fixture.ts";
import { execution } from "./worker.ts";
export { TrialProvider } from "./trusted-fixture.ts";

const verifyRecovery = verifier({}, "tracked");
const strict = { onExcessProperty: "error" } as const;
const same = Schema.toEquivalence(Target);
const sameOrder = Schema.toEquivalence(Order);
const read = Schema.decodeUnknownOption(HoldRecord, strict);

// Bound the stream and comparison. A stalled request cannot hold the
// environment indefinitely. Reject extra bytes without buffering them.
function exactBody(body: ReadableStream<Uint8Array>, expected: Uint8Array) {
  return Effect.acquireUseRelease(
    Effect.try({ try: () => body.getReader(), catch: () => deny() }),
    (reader) =>
      Effect.gen(function* () {
        let offset = 0;
        for (;;) {
          const chunk = yield* Effect.tryPromise({
            try: () => reader.read(),
            catch: () => deny(),
          });
          if (chunk.done) return offset === expected.length;
          if (
            !chunk.value.length ||
            chunk.value.length > expected.length - offset
          )
            return false;
          for (const byte of chunk.value)
            if (expected[offset++] !== byte) return false;
        }
      }),
    (reader) => Effect.sync(() => reader.releaseLock()),
  ).pipe(
    Effect.timeout("1 second"),
    Effect.mapError(() => deny()),
  );
}

const stagedBytes = Effect.fnUntraced(function* (
  bindings: Host["bindings"],
  key: string,
) {
  const staged = yield* Effect.tryPromise({
    try: () => bindings.CONTROL.get(key),
    catch: () => deny(),
  });
  if (!staged || staged.size < 1 || staged.size > 65536)
    return yield* Effect.fail(deny());
  const raw = yield* Effect.tryPromise({
    try: () => staged.arrayBuffer(),
    catch: () => deny(),
  });
  const bytes = new Uint8Array(raw);
  if (bytes.length !== staged.size) return yield* Effect.fail(deny());
  return { bytes, version: staged.version, key };
});

const readDecision = Schema.decodeUnknownOption(GatewayDecision, strict);
const sameDecision = Schema.toEquivalence(GatewayDecision);
const sameHold = Schema.toEquivalence(HoldRecord);

// The operator fences the external writer check through the switch. Release,
// hold and checkpoint share this transaction. Failed readback consumes the slot.
function dispatch(
  host: Host,
  decision: typeof GatewayDecision.Type,
  gateway: typeof GatewayReservation.Type,
  authority: typeof GatewayDecision.Type.authority,
  rules: typeof Rules.Type,
  recordedAt: number,
) {
  const { kv } = host.ctx.storage;
  const saved = readDecision(kv.get(decisionKey));
  const { hold, approver } = decision;
  const { operator, target, policyVersion } = hold.order;
  if (
    Option.isNone(saved) ||
    !sameDecision(saved.value, decision) ||
    kv.get(dispatchKey) !== undefined ||
    kv.get(reconciliationKey) !== undefined
  )
    return deny(409);
  if (
    approver === operator ||
    decision.authority.delegation ||
    decision.authority.policyVersion !== policyVersion ||
    decision.recordedAt < hold.recordedAt ||
    decision.recordedAt > recordedAt ||
    decision.authority.expires <= recordedAt ||
    !grant(rules, approver, "GatewayRecovery", target, recordedAt)
  )
    return deny();
  const expires = Expiry.make(
    rules.expiries.reduce(
      (end, row) =>
        row.principal === operator || row.principal === approver
          ? Math.min(end, row.expires)
          : end,
      Math.min(
        hold.order.expires,
        hold.authority.expires,
        decision.authority.expires,
        authority.expires,
      ),
    ),
  );
  const receipt = DispatchReceipt.make({
    action: "DispatchGatewayRollback",
    decision,
    gateway,
    authority,
    recordedAt,
    expires,
  });
  kv.put(dispatchKey, receipt);
  const stored = Schema.decodeUnknownOption(
    DispatchReceipt,
    strict,
  )(kv.get(dispatchKey));
  if (
    Option.isNone(stored) ||
    !Schema.toEquivalence(DispatchReceipt)(receipt, stored.value)
  )
    return deny(503);
  return Response.json(receipt, { headers: { "Cache-Control": "no-store" } });
}

const handleRecovery = Effect.fnUntraced(function* (
  host: Host,
  request: Request,
  path:
    | "/_hold"
    | "/_approve-recovery"
    | "/_dispatch-recovery"
    | "/_recovery-status"
    | "/_reconcile-recovery",
  dispatchDelayMs: number,
  verificationLeadMs: number,
  reconcile: typeof recordRecovery,
) {
  const { ctx, bindings } = host;
  const { storage, id } = ctx;
  const { kv } = storage;
  const scope = id.name;
  if (!scope || request.method !== "POST") return deny();
  const key = scope + "/recovery-hold";
  if (!request.body) return deny();
  const staged = yield* stagedBytes(bindings, key);
  const { bytes } = staged;
  // Exactly one encoding per order, including on an authorised retry.
  const order = yield* canonicalControl(Order, bytes);
  const { target, operator, policyVersion } = order;
  if (target.scope !== scope || !scope.endsWith("/production")) return deny();
  const clock = yield* Clock.Clock;
  const verification = recoveryClock(clock, verificationLeadMs);
  const session = yield* authorize(
    bindings.CONTROL,
    request,
    {
      action: "Rollback",
      target,
    },
    verifyRecovery,
  ).pipe(Effect.provideService(Clock.Clock, verification.clock));
  const { principal: actor, authority, rules } = session;
  if (
    !actor.startsWith("user:") ||
    (path === "/_approve-recovery" ? actor === operator : actor !== operator) ||
    authority.policyVersion !== policyVersion
  )
    return deny();
  const consent =
    path !== "/_hold"
      ? yield* stagedBytes(bindings, scope + "/recovery-consent")
      : undefined;
  const controls = consent ? [staged, consent] : [staged];
  const inspect = path === "/_recovery-status";
  const final =
    inspect ||
    path === "/_dispatch-recovery" ||
    path === "/_reconcile-recovery";
  const approved = final
    ? Option.getOrUndefined(readDecision(kv.get(decisionKey)))
    : undefined;
  if (final && !approved) return deny(409);
  let gateway: typeof GatewayReservation.Type | undefined;
  let incident: typeof RetainedIncident.Type | undefined;
  let expectedBody = consent?.bytes ?? bytes;
  let recovery:
    | Effect.Success<ReturnType<typeof verifyConfirmation>>
    | undefined;
  if (!final && !(yield* exactBody(request.body, expectedBody))) return deny();
  const savedHold = read(kv.get(recoveryHoldKey));
  if (consent) {
    if (
      Option.isNone(savedHold) ||
      !sameOrder(savedHold.value.order, order) ||
      (approved && !sameHold(approved.hold, savedHold.value))
    )
      return deny(409);
    const expected = yield* Schema.encodeEffect(Schema.fromJsonString(Consent))(
      {
        action: "ApproveGatewayRollback",
        hold: savedHold.value,
        approver: approved?.approver ?? actor,
      },
    ).pipe(Effect.mapError(() => deny()));
    const canonical = new TextEncoder().encode(expected);
    if (
      canonical.length !== consent.bytes.length ||
      !canonical.every((byte, i) => consent.bytes[i] === byte)
    )
      return deny();
    if (!order.gatewayEvidence || !order.incidentEvidence) return deny(409);
    const evidence = yield* stagedBytes(bindings, scope + "/recovery-gateway");
    const original = yield* stagedBytes(bindings, scope + "/recovery-incident");
    controls.push(evidence, original);
    gateway = yield* gatewayReservation(
      evidence.bytes,
      order,
      savedHold.value.recordedAt,
    );
    incident = yield* verifyIncident(
      original.bytes,
      savedHold.value,
      rules.policy.issuer,
    );
    if (inspect || path === "/_reconcile-recovery") {
      const confirmation = yield* stagedBytes(
        bindings,
        scope + "/recovery-confirmation",
      );
      controls.push(confirmation);
      recovery = yield* verifyConfirmation(incident, confirmation.bytes, order);
      expectedBody = inspect
        ? new TextEncoder().encode(
            yield* Schema.encodeEffect(Schema.fromJsonString(RecoveryQuery))({
              action: "ReadGatewayRecovery",
              target,
              incidentEvidence: order.incidentEvidence,
            }).pipe(Effect.mapError(() => deny())),
          )
        : recovery.body;
    } else if (approved) {
      expectedBody = new TextEncoder().encode(
        yield* Schema.encodeEffect(Schema.fromJsonString(DispatchRequest))({
          action: "DispatchGatewayRollback",
          decision: approved,
        }).pipe(Effect.mapError(() => deny())),
      );
    }
  }
  if (final && !(yield* exactBody(request.body, expectedBody))) return deny();
  yield* checkWriter(kv, bindings, request, target.scope);
  for (const record of controls) {
    const latest = yield* Effect.tryPromise({
      try: () => bindings.CONTROL.head(record.key),
      catch: () => deny(),
    });
    if (latest?.version !== record.version) return deny();
  }
  const checkedAt = yield* current(bindings.CONTROL, session);
  const commit = () => {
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
    if (consent) {
      if (
        Option.isNone(previous) ||
        !incident ||
        !freshApplicationWriter(kv, hasImport(kv), bindings.HANDOVER) ||
        target.generation === 0
      )
        return deny(409);
      const checkpoint = applicationCheckpoint(
        kv,
        previous.value,
        incident.failure,
      );
      if (
        checkpoint === undefined ||
        (checkpoint === null && target.generation !== 1)
      )
        return deny(409);
      // A null checkpoint cannot reconcile or erase a known live time.
      // Only a genuinely unknown acknowledgement has a zero lower bound.
      const liveTime = kv.get("appliedAt");
      const times = replayHeldApplication(
        kv,
        state.value,
        target,
        checkpoint ?? (Schema.is(Timestamp)(liveTime) ? liveTime : undefined),
        previous.value.recordedAt,
      );
      const held = previous.value;
      if (
        !times ||
        !orderedPolicies(
          {
            prefix: [],
            windows: times.windows,
            suffix: [
              policyUse(held.authority, held.recordedAt, held.recordedAt, [
                { action: "GatewayRecovery", principal: operator, target },
              ]),
            ],
          },
          [],
          [],
          session,
        )
      )
        return deny(409);
    }
    const recordedAt =
      clock.currentTimeMillisUnsafe() +
      (path === "/_dispatch-recovery" ? dispatchDelayMs : 0);
    if (
      !verification.validAt(session.sessionActiveAt, checkedAt, recordedAt) ||
      recordedAt >= authority.expires ||
      recordedAt >= order.expires ||
      !grant(rules, actor, "GatewayRecovery", target, recordedAt)
    )
      return deny();
    if (saved !== undefined) {
      if (
        Option.isNone(previous) ||
        !sameOrder(previous.value.order, order) ||
        previous.value.actor !== operator ||
        previous.value.authority.policyVersion !== policyVersion ||
        previous.value.authority.delegation !== undefined ||
        previous.value.recordedAt >= previous.value.authority.expires ||
        previous.value.recordedAt >= order.expires ||
        previous.value.recordedAt > recordedAt
      )
        return deny(409);
      if (consent) {
        if (
          Option.isNone(savedHold) ||
          !sameHold(savedHold.value, previous.value) ||
          recordedAt >= previous.value.authority.expires ||
          !grant(rules, operator, "GatewayRecovery", target, recordedAt)
        )
          return deny();
        if (!gateway) return deny(409);
        if (final) {
          if (!approved) return deny(409);
          if (path === "/_dispatch-recovery")
            return dispatch(
              host,
              approved,
              gateway,
              authority,
              rules,
              recordedAt,
            );
          if (!recovery) return deny(409);
          const finish = inspect ? recoveryStatus : reconcile;
          return finish(
            kv,
            recovery.command,
            { ...session, gateway },
            recordedAt,
          );
        }
        // Only the first successful approval returns a decision. A lost
        // reply requires independent reconciliation, never another dispatch.
        if (
          kv.get(decisionKey) !== undefined ||
          kv.get(dispatchKey) !== undefined ||
          kv.get(reconciliationKey) !== undefined
        )
          return deny(409);
        const decision = GatewayDecision.make({
          action: "ApproveGatewayRollback",
          hold: previous.value,
          approver: actor,
          authority,
          recordedAt,
        });
        kv.put(decisionKey, decision);
        const stored = Schema.decodeUnknownOption(
          GatewayDecision,
          strict,
        )(kv.get(decisionKey));
        if (
          Option.isNone(stored) ||
          !Schema.toEquivalence(GatewayDecision)(decision, stored.value)
        )
          return deny(503);
        return Response.json(decision, {
          headers: { "Cache-Control": "no-store" },
        });
      }
      return Response.json(previous.value, {
        headers: { "Cache-Control": "no-store" },
      });
    }
    if (
      consent ||
      kv.get(decisionKey) !== undefined ||
      kv.get(dispatchKey) !== undefined
    )
      return deny(409);
    const appliedAt = kv.get("appliedAt");
    // Never make the emergency stop depend on observation metadata.
    // An absent or uncertain checkpoint cannot support reconciliation.
    const checkpoint =
      Schema.is(Timestamp)(appliedAt) &&
      appliedAt <= recordedAt &&
      kv.get(heldApplicationTime) === undefined
        ? appliedAt
        : null;
    kv.put(heldApplicationTime, checkpoint);
    const record = HoldRecord.make({ order, actor, authority, recordedAt });
    kv.put(recoveryHoldKey, record);
    const result = read(kv.get(recoveryHoldKey));
    if (
      kv.get(heldApplicationTime) !== checkpoint ||
      Option.isNone(result) ||
      !Schema.toEquivalence(HoldRecord)(record, result.value)
    )
      return deny(503);
    return Response.json(result.value, {
      headers: { "Cache-Control": "no-store" },
    });
  };
  if (!inspect && path !== "/_reconcile-recovery")
    return storage.transactionSync(commit);
  return yield* Effect.try({
    try: () => storage.transactionSync(commit),
    catch: () => deny(503),
  });
});

export class TrustedHost extends Host {
  protected readonly reconcile = recordRecovery;
  protected readonly dispatchDelayMs: number = 0;
  protected readonly verificationLeadMs: number = 0;
  declare readonly bindings: Host["bindings"] & { TRACE?: Fetcher };
  override fetch(request: Request) {
    const { TRACE } = this.bindings;
    if (!TRACE) return this.handle(request);
    const { kv } = this.ctx.storage;
    const path = new URL(request.url).pathname;
    const record = (event: unknown) =>
      Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(event).pipe(
        Effect.orDie,
        Effect.flatMap((body) =>
          Effect.promise(() =>
            TRACE.fetch("https://trace.invalid/", { method: "POST", body }),
          ),
        ),
        Effect.flatMap((response) =>
          response.ok ? Effect.void : Effect.die("trace unavailable"),
        ),
      );
    // Observe every object and path before dispatch. Include the outcome
    // of a held environment command, never the Access assertion.
    const scope = this.ctx.id.name;
    const handle = () => Promise.resolve(this.handle(request));
    return Effect.runPromise(
      Effect.gen(function* () {
        yield* record({ scope, path, method: request.method });
        if (path !== "/_environment") return yield* Effect.promise(handle);
        if (kv.get(recoveryHoldKey) === undefined) {
          const response = yield* Effect.promise(handle);
          yield* record({ state: kv.get("state") });
          return response;
        }
        if (request.method !== "POST") return yield* Effect.promise(handle);
        const copy = request.clone();
        const response = yield* Effect.promise(handle);
        yield* record({
          command: yield* Effect.promise(() => copy.text()),
          assertionPresent: request.headers.has("Cf-Access-Jwt-Assertion"),
          status: response.status,
          hold: kv.get(recoveryHoldKey),
          state: kv.get("state"),
        });
        return response;
      }),
    );
  }
  private handle(request: Request) {
    const path = new URL(request.url).pathname;
    if (
      path !== "/_hold" &&
      path !== "/_approve-recovery" &&
      path !== "/_dispatch-recovery" &&
      path !== "/_recovery-status" &&
      path !== "/_reconcile-recovery"
    )
      return super.fetch(request);
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        handleRecovery(
          this,
          request,
          path,
          this.dispatchDelayMs,
          path === "/_dispatch-recovery" ? this.verificationLeadMs : 0,
          this.reconcile,
        ).pipe(Effect.orElseSucceed((error) => error)),
      ),
    );
  }
}
