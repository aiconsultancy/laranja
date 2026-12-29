import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import { Policy, Principal } from "../../src/hosts/access.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Change, Environment, Generation } from "./environment.ts";
import {
  Consent,
  GatewayDecision,
  HoldRecord,
  Order,
} from "./hold-contract.ts";
import { recoveryHoldKey } from "./host.ts";
import { authenticatedActor } from "./identity.ts";
import {
  ApprovalReminder,
  Escalation,
  missedApproval,
} from "./incident-escalation.ts";
import { owner, storage } from "./incident-fixture.ts";
import { setup } from "./incident-notice-fixture.ts";
import { deliverIncidentNotice } from "./incident-notice.ts";
import { JournalEntry, journalKey } from "./journal.ts";
import { agent, human, runner } from "./signed-fixture.ts";

export type ReminderContract<
  T extends Brand.Brand<"ApprovalReminderId"> = typeof ApprovalReminder.Type.id,
> = T;

const primary = Principal.make("user:primary");
const backup = Principal.make("user:backup");
const team = "operators";
const canonical = Schema.encodeEffect(Schema.fromJsonString(Consent));
const reminder = Schema.fromJsonString(ApprovalReminder);

const trial = Effect.fnUntraced(function* (db: Database) {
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
  } = yield* setup(db);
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
  const state = yield* Schema.decodeEffect(Environment.definition.state)({
    ...target,
    _tag: "executing",
    staticScope: owner,
    live: null,
    requester: human,
    verifier: primary,
    approver: primary,
    executor: runner,
  });
  const start = yield* Schema.encodeEffect(JournalEntry)({
    input: Change.make({
      ...target,
      actor: Principal.make(runner),
      generation: Generation.make(target.generation - 1),
      allowed: true,
      action: {
        _tag: "Start",
        fresh: true,
        compatible: true,
        requesterGranted: true,
        approverGranted: true,
      },
    }),
    receipt: {
      operation: target.operation,
      generation: target.generation,
      result: "executing",
    },
    authority: hold.authority,
  });
  const startKey = journalKey("Start", target.operation);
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

test("one scoped reminder survives ordinary acknowledgement, repeated polls, new evidence and restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { poll, refuse, incident, clock, staged, store, report, submit } =
        yield* trial(db);
      const { nomination } = staged;
      yield* refuse(() => staged);
      const ordinary = yield* incident({ action: "poll" });
      yield* incident({ action: "acknowledge", delivery: ordinary.delivery });
      yield* clock.setTime(staged.stagedAt - 1);
      yield* refuse(() => staged);
      yield* clock.setTime(staged.stagedAt);
      // A missed deadline by itself leaves the original nomination alone.
      const original = yield* canonical(nomination.primary);
      yield* refuse(() => ({ ...staged, consent: original }));
      const before = store.writes();
      const results = yield* Effect.all([poll(), poll()], { concurrency: 2 });
      const first = results[0];
      expect(first).toMatchObject({
        kind: "approval-overdue",
        incident: nomination.incident,
        until: nomination.until,
        scope: report.scope,
        release: report.release,
      });
      expect(String(first.id)).not.toBe(ordinary.delivery);
      const raw = yield* Schema.encodeEffect(reminder)(first);
      expect(
        yield* Schema.decodeEffect(reminder)(raw, {
          onExcessProperty: "error",
        }),
      ).toEqual(first);
      expect(Schema.is(ApprovalReminder.fields.id)("invalid")).toBe(false);
      for (const hidden of [
        primary,
        backup,
        human,
        team,
        nomination.primary.hold.order.approval,
      ])
        expect(raw).not.toContain(hidden);
      expect(store.writes()).toBe(before);
      expect(store.kv.get("recovery:gateway-approval")).toBeUndefined();
      expect(
        yield* submit(store, () => staged.inbox.registration, {
          ...report,
          sample: { ...report.sample, id: hash("later"), at: nomination.due },
        }),
      ).toBe("recorded");
      using reopened = Database.deserialize(db.serialize());
      const restarted = storage(reopened);
      const deliveries = [...results, yield* poll(undefined, restarted)];
      const seen = new Set<typeof first.id>();
      const fresh = deliveries.filter(({ id }) => {
        if (seen.has(id)) return false;
        seen.add(id);
        return true;
      });
      expect(fresh).toEqual([first]);
      expect(restarted.writes()).toBe(0);
      yield* clock.setTime(nomination.until);
      yield* refuse(() => staged);
    }).pipe(Effect.scoped),
  ));

test("only the exact held order and eligible nominated human can receive an escalation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { staged, refuse, clock, request } = yield* trial(db);
      const { nomination, inbox } = staged;
      const { registration } = inbox;
      const { rules } = registration;
      yield* clock.setTime(staged.stagedAt);
      for (const other of [primary, human, agent])
        yield* refuse(() => staged, yield* request(other));
      for (const row of [
        undefined,
        { ...staged, order: staged.order + " " },
        { ...staged, consent: "\ufeff" + staged.consent },
        { ...staged, consent: staged.consent + " " },
        { ...staged, policyVersion: "v2" },
        { ...staged, stagedAt: nomination.due - 1 },
        { ...staged, nomination: { ...nomination, incident: hash("wrong") } },
        {
          ...staged,
          nomination: {
            ...nomination,
            until: nomination.primary.hold.order.expires + 1,
          },
        },
        {
          ...staged,
          nomination: {
            ...nomination,
            primary: { ...nomination.primary, approver: backup },
          },
        },
        { ...staged, inbox: { ...inbox, team: "another" } },
        {
          ...staged,
          inbox: {
            ...inbox,
            registration: { ...registration, serviceId: "another" },
          },
        },
      ])
        yield* refuse(() => row);
      const changed = (next: unknown) => ({
        ...staged,
        inbox: { ...inbox, registration: { ...registration, rules: next } },
      });
      for (const withdrawn of [human, primary, backup, rules.observer]) {
        const revoked = changed({ ...rules, revoked: [withdrawn] });
        yield* refuse(() => revoked);
        yield* refuse(() => (db.inTransaction ? revoked : staged));
      }
      yield* refuse(() => (db.inTransaction ? undefined : staged));
      yield* refuse(() => changed({ ...rules, scope: "studio/shop/staging" }));
      for (const [principal, expires] of [
        [backup, staged.stagedAt],
        [primary, nomination.due - 1],
        [primary, nomination.due],
        [primary, staged.stagedAt],
      ] as const)
        yield* refuse(() =>
          changed({
            ...rules,
            expiries: rules.expiries.map((row) =>
              row.principal === principal ? { ...row, expires } : row,
            ),
          }),
        );
      // A Viewer assignment cannot borrow the same person's unrelated Admin role.
      const support = changed({
        ...rules,
        policy: {
          ...rules.policy,
          members: [
            ...rules.policy.members,
            { team: "support", principal: backup },
          ],
        },
      });
      yield* refuse(() => ({
        ...support,
        nomination: { ...nomination, team: "support" },
        inbox: { ...support.inbox, team: "support" },
      }));
      yield* refuse(() =>
        changed({
          ...rules,
          policy: {
            ...rules.policy,
            grants: [{ team, production: "Viewer", preview: null }],
          },
        }),
      );
      yield* refuse(() =>
        changed({
          ...rules,
          policy: {
            ...rules.policy,
            changeScope: { organizationId: "studio", projectId: "foreign" },
          },
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("a decided or inconsistent recovery stops delivery without changing its journal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        staged,
        refuse,
        clock,
        store,
        replacement,
        poll,
        state,
        start,
        startKey,
      } = yield* trial(db);
      yield* clock.setTime(staged.stagedAt);
      const saved = yield* poll();
      // Keep the stored hold and both consent requests consistent to isolate
      // operator authority from the byte and journal checks.
      const { nomination } = staged;
      const { hold } = replacement;
      const { operation, generation, plan } = hold.order.target;
      for (const authority of [
        { ...hold.authority, expires: nomination.until - 1 },
        {
          ...hold.authority,
          delegation: {
            id: "delegated",
            delegator: human,
            agent,
            team,
            operation,
            generation,
            plan,
            expires: nomination.until,
          },
        },
      ]) {
        const revised = yield* Schema.decodeEffect(HoldRecord)({
          ...hold,
          authority,
        });
        const consent = yield* canonical({ ...replacement, hold: revised });
        const primary = { ...nomination.primary, hold: revised };
        store.transactionSync(() => store.kv.put(recoveryHoldKey, revised));
        yield* refuse(() => ({
          ...staged,
          nomination: { ...nomination, primary },
          consent,
        }));
      }
      store.transactionSync(() => store.kv.put(recoveryHoldKey, hold));
      const decision = GatewayDecision.make({
        ...replacement,
        authority: replacement.hold.authority,
        recordedAt: staged.stagedAt,
      });
      const before = store.writes();
      for (const [key, value] of [
        ["state", undefined],
        ["state", { ...state, generation: state.generation + 1 }],
        ["state", { ...state, staticScope: "studio/other/production" }],
        ["state", { ...state, operation: "other" }],
        [startKey, undefined],
        [startKey, { ...start, authority: undefined }],
        [
          startKey,
          {
            ...start,
            receipt: { ...start.receipt, generation: state.generation + 1 },
          },
        ],
        ["pending", replacement.hold.order.target],
        ["recovery:gateway-dispatch", {}],
        ["recovery:gateway-approval", null],
        ["appliedAt", staged.inbox.registration.appliedAt + 1],
        [
          "applied",
          { ...staged.inbox.registration.target, operation: "other" },
        ],
        ["dispatch", false],
        [recoveryHoldKey, { ...replacement.hold, recordedAt: staged.stagedAt }],
      ] as const) {
        // The first read is sound. Only the transaction sees the inconsistency.
        const source = {
          ...store,
          kv: {
            ...store.kv,
            get: (slot: string) =>
              db.inTransaction && slot === key ? value : store.kv.get(slot),
          },
        };
        expect((yield* Effect.flip(poll(undefined, source))).status).toBe(403);
      }
      expect(store.writes()).toBe(before);
      expect(yield* poll()).toEqual(saved);
      // The decision wins between the initial read and delivery.
      const source = {
        ...store,
        transactionSync: <A>(run: () => A) => {
          store.transactionSync(() =>
            store.kv.put("recovery:gateway-approval", decision),
          );
          return store.transactionSync(run);
        },
      };
      expect((yield* Effect.flip(poll(undefined, source))).status).toBe(403);
      yield* refuse(() => staged);
      expect(store.kv.get("recovery:gateway-approval")).toEqual(decision);
    }).pipe(Effect.scoped),
  ));
