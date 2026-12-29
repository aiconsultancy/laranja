import type { Database } from "bun:sqlite";
import { expect } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Policy, Principal } from "../../src/hosts/access.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Change, Environment, Generation } from "./environment.ts";
import { Consent, HoldRecord, Order } from "./hold-contract.ts";
import { recoveryHoldKey } from "./host.ts";
import { authenticatedActor } from "./identity.ts";
import { Escalation, missedApproval } from "./incident-escalation.ts";
import { owner } from "./incident-fixture.ts";
import { setup } from "./incident-notice-fixture.ts";
import { deliverIncidentNotice } from "./incident-notice.ts";
import { JournalEntry, journalKey } from "./journal.ts";
import { human, runner } from "./signed-fixture.ts";

export const primary = Principal.make("user:primary");
export const backup = Principal.make("user:backup");
export const team = "operators";
export const canonical = Schema.encodeEffect(Schema.fromJsonString(Consent));

export const trial = Effect.fnUntraced(function* (
  db: Database,
  mode?: "rollback",
) {
  const {
    store,
    now,
    clock,
    verify,
    recipientToken,
    inbox,
    rules,
    report,
    submit,
  } = yield* setup(db, undefined, mode);
  const request = Effect.fnUntraced(function* (principal: string) {
    const token = yield* recipientToken(principal, {
      iat: Math.floor(now / 1000),
    });
    return new Request("https://coordinator.example.org", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
  });
  const policy = yield* Schema.decodeEffect(Policy)({
    ...rules.policy,
    members: [
      ...rules.policy.members,
      ...[human, primary, backup].map((principal) => ({ principal, team })),
    ],
    grants: [
      ...rules.policy.grants,
      { team, production: "Admin", preview: null },
    ],
  });
  const registration = {
    ...inbox.registration,
    rules: {
      ...rules,
      policy,
      expiries: [
        ...rules.expiries,
        ...[primary, backup].map((principal) => ({
          principal,
          expires: now + 60_000,
        })),
      ],
    },
  };
  // Synthetic coordinator snapshot. Neither the poll nor an incident
  // acknowledgement can install a hold, nominate an approver or decide it.
  const operator = yield* authenticatedActor(
    policy,
    yield* request(human),
    verify,
  ).pipe(Effect.provideService(Clock.Clock, clock));
  const policyVersion = "v1";
  const hold = yield* Schema.decodeEffect(HoldRecord)({
    order: {
      target: registration.target,
      operator: operator.principal,
      deployment: "11111111-2222-3333-4444-111111111111",
      approval: hash("rollback-plan"),
      expires: now + 30_000,
      policyVersion,
    },
    actor: operator.principal,
    authority: { expires: operator.expires, policyVersion },
    recordedAt: now,
  });
  const original = Consent.make({
    action: "ApproveGatewayRollback",
    hold,
    approver: primary,
  });
  const replacement = Consent.make({ ...original, approver: backup });
  const staged = yield* Schema.decodeEffect(Escalation)({
    nomination: {
      incident: inbox.id,
      primary: original,
      requestedAt: now,
      due: now + 1000,
      backup,
      team,
      until: now + 10_000,
    },
    inbox: { ...inbox, recipient: backup, registration, team },
    order: yield* Schema.encodeEffect(Schema.fromJsonString(Order))(hold.order),
    consent: yield* canonical(replacement),
    policyVersion,
    stagedAt: now + 2000,
  });
  const { target } = hold.order;
  if (!target.plan.evidence) return yield* Effect.die("expected static target");
  const state = yield* Schema.decodeEffect(Environment.definition.state)({
    ...target,
    staticScope: owner,
    verifier: primary,
    ...(mode === "rollback"
      ? {
          _tag: "recovering",
          executor: human,
          live: hash("R41"),
          liveEvidence: hash("prior"),
          previous: {
            release: target.plan.release,
            evidence: target.plan.evidence,
          },
        }
      : {
          _tag: "executing",
          live: null,
          requester: human,
          approver: primary,
          executor: runner,
        }),
  });
  const input = yield* Schema.decodeEffect(Change)({
    _tag: "Change",
    ...target,
    actor: mode === "rollback" ? human : runner,
    generation: Generation.make(target.generation - 1),
    allowed: true,
    action:
      mode === "rollback"
        ? {
            _tag: "Rollback",
            artifactVerified: true,
            proof: {
              promotionId: hash("original-plan"),
              id: target.plan.evidence,
              release: target.plan.release,
              generation: target.generation - 3,
              verifier: primary,
            },
          }
        : {
            _tag: "Start",
            fresh: true,
            compatible: true,
            requesterGranted: true,
            approverGranted: true,
          },
  });
  const start = yield* Schema.encodeEffect(JournalEntry)({
    input,
    receipt: {
      operation: target.operation,
      generation: target.generation,
      result: "executing",
    },
    authority: hold.authority,
  });
  const startKey = journalKey(input.action._tag, target.operation);
  store.transactionSync(() => {
    store.kv.put("state", state);
    store.kv.put(startKey, start);
    store.kv.put("dispatch", true);
    store.kv.put(recoveryHoldKey, hold);
  });
  const login = yield* request(backup);
  const poll = (
    current: () => unknown = () => staged,
    source = store,
    actor: Request = login,
  ) =>
    missedApproval(source, owner, current, verify, actor).pipe(
      Effect.provideService(Clock.Clock, clock),
    );
  const refuse = Effect.fnUntraced(function* (
    current: () => unknown,
    actor: Request = login,
  ) {
    const writes = store.writes();
    const response = yield* Effect.flip(poll(current, store, actor));
    expect(response.status).toBe(403);
    expect(response.body).toBeNull();
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(store.writes()).toBe(writes);
  });
  const incident = (input: unknown) =>
    deliverIncidentNotice(
      input,
      store,
      owner,
      () => staged.inbox,
      verify,
      login,
    ).pipe(Effect.provideService(Clock.Clock, clock));
  return {
    poll,
    refuse,
    incident,
    clock,
    staged,
    store,
    replacement,
    state,
    start,
    startKey,
    request,
    report,
    submit,
  };
});
