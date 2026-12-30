import { expect } from "bun:test";

import { Clock, DateTime, Effect, Option, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Update } from "../../src/hosts/platform-receipts.ts";
import {
  OwnerAfter,
  OwnerTarget,
  targetFingerprint,
} from "../../tools/owner-probe-contract.ts";
import type { Target } from "./delivery.ts";
import type { Environment } from "./environment.ts";
import {
  type beginComparison,
  bindClients,
  clientWindow,
  compareClients,
  operatorSession,
} from "./hold-client-fixture.ts";
import {
  decisionKey,
  dispatchKey,
  GatewayGeneration,
  RecoveryStatus,
} from "./hold-contract.ts";
import {
  applicationCheckpoint,
  Confirmation,
  heldApplicationTime,
  Reconcile,
  Reconciled,
  recordRecovery,
  recoveryStatus,
  RetainedIncident,
  verifyConfirmation,
  verifyIncident,
  freshConfirmation,
} from "./hold-reconcile.ts";
import { gatewayKeys } from "./lockout-runtime-fixture.ts";
import { Expiry, Rules } from "./permissions.ts";
import type { CoordinatorRuntime, HoldFault } from "./runtime.ts";
import { human, reviewer } from "./signed-fixture.ts";

const strict = { onExcessProperty: "error" } as const;
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const bytes = (text: string) => new TextEncoder().encode(text);

// The operator publishes these records alongside the gateway evidence. The
// requester cannot publish evidence via the signed reconciliation command.
export const retainIncident = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  scope: typeof Target.Type.scope,
  policy: typeof Rules.Encoded,
  state: typeof Environment.definition.state.Type,
  original: unknown,
) {
  const keep = Effect.fnUntraced(function* (name: string, body: string) {
    const control = yield* host.control;
    const saved = yield* Effect.promise(() =>
      control.put(scope + "/recovery-" + name, body, {
        onlyIf: { etagDoesNotMatch: "*" },
      }),
    );
    expect(saved).not.toBeNull();
  });
  const retained = yield* Schema.decodeUnknownEffect(RetainedIncident)(
    original,
    strict,
  );
  const originalText = yield* Schema.encodeEffect(
    Schema.fromJsonString(RetainedIncident),
  )(retained);
  yield* keep("incident", originalText);
  const reconcileWriter = Effect.fnUntraced(function* (
    recovered: unknown,
    earlier: unknown,
    wrongProbe: unknown,
    fault: HoldFault | undefined,
    timing: ReturnType<typeof beginComparison>,
  ) {
    const clock = yield* Clock.Clock;
    const confirmation = yield* Schema.decodeUnknownEffect(Confirmation)(
      recovered,
      strict,
    );
    const controls = {
      session: yield* operatorSession(60),
      confirmation,
      rules: yield* Schema.decodeEffect(Rules)(policy, strict),
    };
    expect(confirmation.ownerAfter).toBe(OwnerAfter.make(timing.ownerAfter));
    const clients = clientWindow(controls, timing.late.source);
    const positive = clientWindow(controls, timing.positive.source);
    const pending = timing.pending.map(({ client, source }) => ({
      client,
      window: clientWindow(controls, source),
    }));
    const inconsistent = clientWindow(controls, timing.inconsistent.source);
    const withdrawal = clientWindow(controls, timing.withdrawal.source);
    const { dispatch, receipt, ownerAfter, identity, probe } = confirmation;
    const { hold } = dispatch.decision;
    const { order } = hold;
    const checked = yield* verifyIncident(
      bytes(originalText),
      hold,
      retained.target.issuer,
    );
    const { target, promotion, failure } = retained;
    const incident = { target, promotion, failure };
    const command = Reconcile.make({
      action: "ReconcileGatewayRollback",
      incident,
      confirmation,
    });
    const body = yield* Schema.encodeEffect(Schema.fromJsonString(Reconcile))(
      command,
    );
    expect(yield* json(command)).toBe(body);
    const keys = yield* gatewayKeys;
    const submit = Effect.fnUntraced(function* (
      text: string,
      actor: string = human,
      path = "/_reconcile-recovery",
    ) {
      const token = yield* keys.token(actor);
      return yield* host.request(
        scope,
        new Request("https://coordinator.test" + path, {
          method: "POST",
          body: text,
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
      );
    });
    expect((yield* submit(body)).status).toBe(403);
    expect(freshConfirmation(confirmation, ownerAfter)).toBe(false);
    expect(freshConfirmation(confirmation, ownerAfter + 30_000)).toBe(true);
    expect(freshConfirmation(confirmation, ownerAfter + 30_001)).toBe(false);
    const confirmationText = Schema.encodeEffect(
      Schema.fromJsonString(Confirmation),
    );
    const [active, parent, predecessor] = confirmation.history.deployments;
    for (const deployments of [
      [active, parent],
      [
        active,
        parent,
        predecessor,
        { ...predecessor, id: "66666666-6666-4666-8666-666666666666" },
      ],
    ]) {
      const bad = yield* json({ ...confirmation, history: { deployments } });
      const rejected = yield* Effect.flip(
        verifyConfirmation(checked, bytes(bad), order),
      );
      expect(rejected.status).toBe(403);
    }
    for (const bad of [
      { ...confirmation, identity: earlier },
      { ...confirmation, identity: { ...identity, principal: reviewer } },
      {
        ...confirmation,
        identity: { ...identity, origin: "https://other.example.com" },
      },
      { ...confirmation, identity: { ...identity, read: false } },
      { ...confirmation, probe: wrongProbe },
      { ...confirmation, ownerAfter: dispatch.recordedAt - 1 },
      {
        ...confirmation,
        identity: { ...identity, servedVersion: promotion.version },
      },
      { ...confirmation, receipt: { ...receipt, version: promotion.version } },
      {
        ...confirmation,
        receipt: {
          ...receipt,
          deployment: "66666666-6666-4666-8666-666666666666",
        },
      },
      {
        ...confirmation,
        history: {
          deployments: [
            active,
            {
              ...parent,
              annotations: { "workers/message": "other promotion" },
            },
            predecessor,
          ],
        },
      },
      {
        ...confirmation,
        probe: {
          ...probe,
          observedAt: DateTime.make(ownerAfter).pipe(
            Option.getOrThrow,
            DateTime.formatIso,
          ),
        },
      },
    ]) {
      const invalid = yield* Schema.decodeUnknownEffect(Confirmation)(
        bad,
        strict,
      );
      const error = yield* Effect.flip(
        verifyConfirmation(
          checked,
          bytes(yield* confirmationText(invalid)),
          order,
        ),
      );
      expect(error.status).toBe(409);
    }
    const proof = yield* confirmationText(confirmation);
    const invalid = yield* Effect.flip(
      verifyIncident(bytes(originalText + " "), hold, retained.target.issuer),
    );
    expect(invalid.status).toBe(403);
    yield* keep("confirmation", proof);
    const incidentEvidence = order.incidentEvidence;
    if (!incidentEvidence) return yield* Effect.die("Missing incident digest");
    expect(hash(originalText)).toBe(incidentEvidence);
    const query = yield* json({
      action: "ReadGatewayRecovery",
      target: order.target,
      incidentEvidence,
    });
    const read = (actor: string = human, text = query) =>
      submit(text, actor, "/_recovery-status");
    expect((yield* read()).status).toBe(409);
    expect((yield* read(human, body)).status).toBe(403);
    expect((yield* submit(query)).status).toBe(403);
    const replaceGateway = Effect.fnUntraced(function* () {
      const control = yield* host.control;
      const key = scope + "/recovery-gateway";
      const stored = yield* Effect.promise(() => control.get(key));
      if (!stored) return yield* Effect.die("Missing gateway evidence");
      const text = yield* Effect.promise(() => stored.text());
      yield* Effect.promise(() => control.put(key, text + " "));
      expect((yield* submit(body)).status).toBe(409);
      yield* Effect.promise(() => control.delete(key));
      expect((yield* submit(body)).status).toBe(403);
      yield* Effect.promise(() => control.put(key, text));
    });
    const replaceEvidence = Effect.fnUntraced(function* (
      onRefusal?: Effect.Effect<void>,
    ) {
      // Model a mix-up between two targets for the same Worker. Both
      // replacement probes and the identity agree with the other target.
      const update = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
        retained.plan,
      );
      const control = yield* host.control;
      const replace = (key: string, text: string) =>
        Effect.promise(() => control.put(scope + "/recovery-" + key, text));
      for (const change of [
        { owner: reviewer },
        { origin: "https://other.example.com" },
      ]) {
        const other = yield* Schema.decodeEffect(OwnerTarget)({
          ...target,
          ...change,
        });
        const swapped = {
          ...incident,
          target: other,
          failure: {
            ...failure,
            targetFingerprint: targetFingerprint({
              ...other,
              version: promotion.version,
              digest: update.manifest.moduleDigest,
            }),
          },
        };
        const matching = {
          ...confirmation,
          identity: {
            ...identity,
            principal: other.owner,
            origin: other.origin,
          },
          probe: {
            ...probe,
            targetFingerprint: targetFingerprint({
              ...other,
              version: receipt.version,
              digest: update.recoveryDigest,
            }),
          },
        };
        const text = yield* json({ ...swapped, plan: retained.plan });
        yield* replace("incident", text);
        yield* replace("confirmation", yield* json(matching));
        const otherBody = yield* json({
          ...command,
          incident: swapped,
          confirmation: matching,
        });
        expect((yield* submit(otherBody)).status).toBe(409);
        expect((yield* read()).status).toBe(409);
        if (onRefusal && "owner" in change) yield* onRefusal;
        // Even a corresponding change to the staged order must fail
        // against the original durable hold.
        yield* replace(
          "hold",
          yield* json({ ...order, incidentEvidence: hash(text) }),
        );
        expect((yield* submit(otherBody)).status).toBe(409);
        yield* replace("hold", yield* json(order));
      }
      yield* replace("incident", originalText);
      yield* replace("confirmation", proof);
      yield* replace(
        "hold",
        yield* json({ ...order, incidentEvidence: undefined }),
      );
      expect((yield* submit(body)).status).toBe(409);
      yield* replace("hold", yield* json(order));
      yield* replaceGateway();
    });
    // Only the separate readback-fault runtime may replace the staged
    // evidence. Leave the positive comparison store frozen throughout.
    if (fault === "readback-hold") yield* replaceEvidence();
    for (const actor of [reviewer, dispatch.decision.approver])
      expect((yield* submit(body, actor)).status).toBe(403);
    for (const patch of [
      {
        incident: {
          ...incident,
          promotion: { ...promotion, deployment: receipt.deployment },
        },
      },
      { incident: { ...incident, failure: probe } },
      {
        confirmation: {
          ...confirmation,
          receipt: {
            ...receipt,
            deployment: "66666666-6666-4666-8666-666666666666",
          },
        },
      },
      { confirmation: { ...confirmation, identity: earlier } },
      { confirmation: { ...confirmation, probe: wrongProbe } },
      {
        confirmation: {
          ...confirmation,
          dispatch: { ...dispatch, recordedAt: dispatch.recordedAt - 1 },
        },
      },
      { confirmation: { ...confirmation, ownerAfter: undefined } },
    ])
      expect(
        (yield* submit(yield* json({ ...command, ...patch }))).status,
      ).toBe(403);
    const check = Effect.fnUntraced(function* (status: "recorded" | "replay") {
      const response = yield* submit(body);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const result = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          status: Schema.Literal(status),
          record: Reconciled,
        }),
        strict,
      )(yield* Effect.promise<unknown>(() => response.json()));
      expect(result.record.command).toEqual(command);
      expect(dispatch.gateway).toEqual({
        base: {
          generation: GatewayGeneration.make(1),
          deployment: promotion.deployment,
          version: promotion.version,
        },
        retained: {
          generation: GatewayGeneration.make(0),
          deployment: predecessor.id,
          version: receipt.version,
        },
        generation: GatewayGeneration.make(2),
      });
      expect(result.record.gateway).toEqual({
        generation: GatewayGeneration.make(2),
        deployment: receipt.deployment,
        version: receipt.version,
      });
      expect(result.record.authority.policyVersion).toBe(order.policyVersion);
      expect(result.record.recordedAt).toBeGreaterThan(ownerAfter);
      return result.record;
    });
    if (fault && fault !== "readback-hold") {
      const refused = Effect.fnUntraced(function* () {
        expect((yield* submit(body)).status).toBe(409);
      });
      yield* refused();
      return refused;
    }
    if (fault === "readback-hold") {
      const failed = yield* submit(body);
      expect(failed.status).toBe(503);
      expect(failed.headers.get("Cache-Control")).toBe("no-store");
      expect(yield* Effect.promise(() => failed.text())).toBe("");
      expect((yield* read()).status).toBe(409);
    }
    // Discard the first successful receipt body in the interruption
    // case. Only the exact authorised replay may supply the receipt.
    if (!fault) {
      const firstRead = clock.currentTimeMillisUnsafe();
      expect(freshConfirmation(confirmation, firstRead)).toBe(true);
      const suspended = clientWindow(controls, timing.early.source);
      expect(yield* Effect.flip(compareClients(host, suspended))).toMatchObject(
        { phase: "grant" },
      );
      expect(clients.active(firstRead)).toBe(false);
      expect(clients.active()).toBe(true);
      for (const { client, window } of pending)
        yield* compareClients(host, window, client);
      expect((yield* submit(body)).status).toBe(200);
      // Separate operator windows for negative controls. Expiry, a rewind
      // or a revoked grant closes the window across a coordinator restart.
      const now = yield* Clock.currentTimeMillis;
      let wall = now;
      const sample = {
        currentTimeMillisUnsafe: () => wall,
        monotonicTimeNanosUnsafe: () => 0n,
      };
      const source = {
        clock: sample,
        checkpoint: { wall: confirmation.ownerAfter, tick: 0n },
      };
      // A signed session can expire before confirmation or grants.
      const short = clientWindow(
        { ...controls, session: yield* operatorSession(5) },
        source,
      );
      const longer = clientWindow(controls, source);
      expect(short.active()).toBe(true);
      wall = short.session.exp * 1_000;
      expect(longer.active()).toBe(true);
      expect(short.active()).toBe(false);
      wall = now;
      const expired = clientWindow(controls, source);
      const rewound = clientWindow(controls, source);
      const revocable = { ...controls };
      const revoked = clientWindow(revocable, source);
      const revokedClient = clientWindow(revocable, source);
      for (const window of [expired, rewound, revoked, revokedClient])
        expect(window.active()).toBe(true);
      wall = confirmation.ownerAfter + 30_001;
      expect(expired.active()).toBe(false);
      wall = now - 1;
      expect(rewound.active()).toBe(false);
      wall = now;
      revocable.rules = {
        ...controls.rules,
        revoked: [dispatch.decision.approver],
      };
      expect(revoked.window.active()).toBe(false);
      expect(revokedClient.active()).toBe(false);
      revocable.rules = controls.rules;
      // Reopen coordinator storage before the very first receipt readback.
      yield* host.restart;
      expect((yield* read()).status).toBe(200);
      for (const window of [
        ...pending.map(({ window }) => window),
        suspended,
        short,
        expired,
        rewound,
        revoked,
      ]) {
        expect(yield* Effect.flip(compareClients(host, window))).toMatchObject({
          phase: "grant",
        });
      }
    }
    const first = yield* check(fault ? "recorded" : "replay");
    const expected: typeof RecoveryStatus.Type = {
      target: order.target,
      incidentEvidence,
      recordedAt: first.recordedAt,
      gateway: {
        installed: dispatch.gateway.retained,
        promoted: dispatch.gateway.base,
        restored: first.gateway,
      },
      writes: "held",
      next: "independent-review",
    };
    const retainedClients = fault
      ? undefined
      : yield* bindClients(host, positive, expected);
    const changed = fault
      ? undefined
      : yield* bindClients(
          host,
          clientWindow(controls, timing.replacement.source),
          expected,
        );
    let firstSecond: number | undefined;
    const checkStatus = Effect.fnUntraced(function* (
      handoffFault?: "refuse" | (() => void),
    ) {
      const response = yield* read();
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      const status = yield* Schema.decodeUnknownEffect(
        RecoveryStatus,
        strict,
      )(yield* Effect.promise<unknown>(() => response.json()));
      expect(status).toEqual(expected);
      if (fault === "readback-hold") {
        if (handoffFault === "refuse") {
          yield* compareClients(host, inconsistent, status, {
            replace: replaceEvidence,
          });
          expect(inconsistent.active()).toBe(false);
        } else {
          expect(
            yield* Effect.flip(compareClients(host, inconsistent)),
          ).toMatchObject({ phase: "grant" });
        }
      } else if (retainedClients && changed) {
        firstSecond ??= Math.floor((yield* Clock.currentTimeMillis) / 1000);
        if (typeof handoffFault === "function") {
          const untilNext =
            (firstSecond + 1) * 1000 - (yield* Clock.currentTimeMillis);
          if (untilNext > 0) yield* Effect.sleep(untilNext + 1);
          expect(
            Math.floor((yield* Clock.currentTimeMillis) / 1000),
          ).toBeGreaterThan(firstSecond);
        }
        yield* retainedClients.compare();
        expect(positive.active()).toBe(true);
        if (handoffFault === "refuse") {
          // Exercise a short signed assertion through the same gateway and
          // restarted coordinator without renewing the owner checkpoint.
          const brief = clientWindow(
            { ...controls, session: yield* operatorSession(5) },
            timing.short.source,
          );
          yield* compareClients(host, brief, status);
          expect(brief.active()).toBe(true);
          // Move only this reader’s wall clock to the exclusive JWT boundary
          // after the signed 200s, inside the CLI's final delivery check.
          const expiry = brief.session.exp * 1_000;
          expect(freshConfirmation(confirmation, expiry)).toBe(true);
          yield* compareClients(host, brief, status, () => {
            timing.short.setWall(expiry);
          });
          expect(brief.active()).toBe(false);
          expect(positive.active()).toBe(true);
          yield* changed.compare();
          changed.bindings.ENVIRONMENTS = { ...changed.namespace };
          for (const { failure, source } of timing.rejected) {
            const rejected = clientWindow(controls, source);
            yield* compareClients(host, rejected, status, failure);
            expect(rejected.active()).toBe(false);
          }
        } else {
          expect(yield* Effect.flip(changed.compare())).toMatchObject({
            phase: "grant",
          });
          // Restoration must not revive the window on the next restart.
          changed.bindings.ENVIRONMENTS = changed.namespace;
          if (handoffFault) expect(withdrawal.active()).toBe(false);
          yield* compareClients(
            host,
            handoffFault ? clients : withdrawal,
            status,
            handoffFault ?? "withdraw",
          );
        }
      }
      for (const actor of [reviewer, dispatch.decision.approver])
        expect((yield* read(actor)).status).toBe(403);
      expect((yield* read(human, query + " ")).status).toBe(403);
    });
    // Exercise the post-confirmation evidence swap against reopened storage.
    if (fault === "readback-hold") yield* host.restart;
    yield* checkStatus("refuse");
    checkTransaction(
      first,
      yield* Schema.decodeEffect(Rules)(policy, strict),
      state,
    );
    return Effect.fnUntraced(function* (handoff?: "suspend") {
      const suspend = () => {
        // Suspension plus a wall correction hides the entire elapsed interval.
        expect(
          freshConfirmation(confirmation, clock.currentTimeMillisUnsafe()),
        ).toBe(true);
        timing.late.suspend();
      };
      yield* checkStatus(handoff === "suspend" ? suspend : undefined);
      if (!fault && handoff === "suspend") {
        expect(yield* Effect.flip(compareClients(host, clients))).toMatchObject(
          {
            phase: "grant",
          },
        );
      }
      expect(yield* check("replay")).toEqual(first);
      expect((yield* submit(body, reviewer)).status).toBe(403);
    });
  });
  return { incidentEvidence: hash(originalText), reconcileWriter };
});

// Isolate the commit checks using the exact command and authority from the
// signed round trip. A byte mismatch on the wire would mask these refusals.
function checkTransaction(
  { command, authority, appliedAt, recordedAt }: typeof Reconciled.Type,
  rules: typeof Rules.Type,
  state: typeof Environment.definition.state.Type,
) {
  const { dispatch, ownerAfter } = command.confirmation;
  const { decision } = dispatch;
  const saved = new Map<string, unknown>([
    ["appliedAt", appliedAt],
    [heldApplicationTime, appliedAt],
    ["state", state],
    [decisionKey, decision],
    [dispatchKey, dispatch],
  ]);
  const session = { authority, rules, gateway: dispatch.gateway };
  const writes: string[] = [];
  const kv = {
    get: (name: string) => saved.get(name),
    put(name: string, value: typeof Reconciled.Type) {
      writes.push(name);
      saved.set(name, value);
    },
  };
  const record = (now: number, current = session) =>
    recordRecovery(kv, command, current, now).status;
  for (const gateway of [
    { ...dispatch.gateway, generation: dispatch.gateway.base.generation },
    {
      ...dispatch.gateway,
      retained: {
        ...dispatch.gateway.retained,
        version: dispatch.gateway.base.version,
      },
    },
    {
      ...dispatch.gateway,
      base: {
        ...dispatch.gateway.base,
        deployment: command.confirmation.receipt.deployment,
      },
    },
  ])
    expect(record(recordedAt, { ...session, gateway })).toBe(409);
  saved.set(dispatchKey, { ...dispatch, gateway: undefined });
  expect(record(recordedAt)).toBe(409);
  saved.set(dispatchKey, { ...dispatch, expires: dispatch.expires - 1 });
  expect(record(recordedAt)).toBe(409);
  saved.set(dispatchKey, dispatch);
  saved.set(decisionKey, { ...decision, recordedAt: decision.recordedAt - 1 });
  expect(record(recordedAt)).toBe(409);
  saved.set(decisionKey, decision);
  // Move both sides together to isolate the two upper bounds.
  const { failure } = command.incident;
  if (failure.ownerAfter === null)
    throw new Error("Missing failure checkpoint");
  const sameTime = Timestamp.make(failure.ownerAfter);
  saved.set("appliedAt", sameTime);
  saved.set(heldApplicationTime, sameTime);
  expect(applicationCheckpoint(kv, decision.hold, failure)).toBe(sameTime);
  const afterFailure = failure.ownerAfter + 1;
  expect(afterFailure).toBeLessThanOrEqual(decision.hold.recordedAt);
  saved.set("appliedAt", afterFailure);
  saved.set(heldApplicationTime, afterFailure);
  expect(record(recordedAt)).toBe(409);
  const afterHold = OwnerAfter.make(decision.hold.recordedAt + 1);
  saved.set("appliedAt", afterHold);
  saved.set(heldApplicationTime, afterHold);
  const later = {
    ...command.incident,
    failure: { ...failure, ownerAfter: afterHold },
  };
  expect(
    recordRecovery(kv, { ...command, incident: later }, session, recordedAt)
      .status,
  ).toBe(409);
  saved.set(heldApplicationTime, appliedAt);
  saved.set("appliedAt", appliedAt - 1);
  expect(record(recordedAt)).toBe(409);
  saved.set("appliedAt", appliedAt);
  saved.set(heldApplicationTime, null);
  expect(record(recordedAt)).toBe(409);
  saved.delete(heldApplicationTime);
  expect(record(recordedAt)).toBe(409);
  saved.set(heldApplicationTime, appliedAt);
  saved.set("state", { ...state, live: "a".repeat(64) });
  expect(record(recordedAt)).toBe(409);
  saved.set("state", { ...state, liveEvidence: "b".repeat(64) });
  expect(record(recordedAt)).toBe(409);
  saved.set("state", state);
  expect(
    record(recordedAt, {
      ...session,
      rules: { ...rules, revoked: [decision.approver] },
    }),
  ).toBe(409);
  expect(record(ownerAfter + 30_001)).toBe(409);
  expect(writes).toEqual([]);
  const inspect = (now: number) =>
    recoveryStatus({ get: kv.get }, command, session, now).status;
  expect(inspect(ownerAfter + 30_000)).toBe(409);
  expect(record(ownerAfter + 30_000)).toBe(200);
  expect(inspect(ownerAfter + 30_000)).toBe(200);
  expect(inspect(ownerAfter + 30_001)).toBe(409);
  expect(inspect(ownerAfter + 29_999)).toBe(409);
  expect(writes).toHaveLength(1);
  const name = writes[0];
  if (!name) throw new Error("Missing recovery");
  const recordBytes = saved.get(name);
  if (!Schema.is(Reconciled)(recordBytes)) throw new Error("Missing record");
  // Exercise dispatch expiry independently of confirmation freshness.
  const expires = Expiry.make(ownerAfter + 30_000);
  const shorter = { ...dispatch, expires };
  const query = {
    ...command,
    confirmation: { ...command.confirmation, dispatch: shorter },
  };
  saved.set(dispatchKey, shorter);
  saved.set(name, {
    ...recordBytes,
    command: query,
    recordedAt: Timestamp.make(expires - 1),
  });
  const status = (now: number) =>
    recoveryStatus({ get: kv.get }, query, session, now).status;
  expect(status(expires - 1)).toBe(200);
  expect(status(expires)).toBe(409);
  saved.set(dispatchKey, dispatch);
  saved.set(name, recordBytes);
  for (const gateway of [
    { ...recordBytes.gateway, generation: dispatch.gateway.base.generation },
    { ...recordBytes.gateway, deployment: dispatch.gateway.base.deployment },
    { ...recordBytes.gateway, version: dispatch.gateway.base.version },
    undefined,
  ]) {
    saved.set(name, { ...recordBytes, gateway });
    expect(inspect(ownerAfter + 30_000)).toBe(409);
    expect(record(ownerAfter + 30_000)).toBe(409);
  }
  saved.set(name, { command });
  expect(record(ownerAfter + 30_000)).toBe(409);
  expect(writes).toHaveLength(1);
}
