import { expect } from "bun:test";

import { DateTime, Effect, Option, Schema } from "effect";

import { OwnerAfter } from "../../tools/owner-probe-contract.ts";
import type { Target } from "./delivery.ts";
import type { Environment } from "./environment.ts";
import { decisionKey, dispatchKey } from "./hold-contract.ts";
import {
  Confirmation,
  heldApplicationTime,
  Reconcile,
  Reconciled,
  recordRecovery,
  RetainedIncident,
  verifyConfirmation,
  freshConfirmation,
} from "./hold-reconcile.ts";
import { gatewayKeys } from "./lockout-runtime-fixture.ts";
import { Rules } from "./permissions.ts";
import type { CoordinatorRuntime, HoldFault } from "./runtime.ts";
import { human, reviewer } from "./signed-fixture.ts";

const strict = { onExcessProperty: "error" } as const;
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const bytes = (text: string) => new TextEncoder().encode(text);

// Two independent, create-only publications by the fenced operator. The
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
  return Effect.fnUntraced(function* (
    recovered: unknown,
    earlier: unknown,
    wrongProbe: unknown,
    fault: HoldFault | undefined,
  ) {
    const confirmation = yield* Schema.decodeUnknownEffect(Confirmation)(
      recovered,
      strict,
    );
    const { dispatch, receipt, ownerAfter, identity, probe } = confirmation;
    const { order } = dispatch.decision.hold;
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
    ) {
      const token = yield* keys.token(actor);
      return yield* host.request(
        scope,
        new Request("https://coordinator.test/_reconcile-recovery", {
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
        history: { ...confirmation.history, parentMessage: "other promotion" },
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
          bytes(originalText),
          bytes(yield* confirmationText(invalid)),
          order,
        ),
      );
      expect(error.status).toBe(409);
    }
    const proof = yield* confirmationText(confirmation);
    const invalid = yield* Effect.flip(
      verifyConfirmation(bytes(originalText + " "), bytes(proof), order),
    );
    expect(invalid.status).toBe(403);
    yield* keep("confirmation", proof);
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
    }
    const first = yield* check("recorded");
    checkTransaction(
      first,
      yield* Schema.decodeEffect(Rules)(policy, strict),
      state,
    );
    return Effect.fnUntraced(function* () {
      expect(yield* check("replay")).toEqual(first);
      expect((yield* submit(body, reviewer)).status).toBe(403);
    });
  });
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
  const session = { authority, rules };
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
      authority,
      rules: { ...rules, revoked: [decision.approver] },
    }),
  ).toBe(409);
  expect(record(ownerAfter + 30_001)).toBe(409);
  expect(writes).toEqual([]);
  expect(record(ownerAfter + 30_000)).toBe(200);
  expect(writes).toHaveLength(1);
  const name = writes[0];
  if (!name) throw new Error("Missing recovery");
  saved.set(name, { command });
  expect(record(ownerAfter + 30_000)).toBe(409);
  expect(writes).toHaveLength(1);
}
