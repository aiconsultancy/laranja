import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { GatewayDecision, HoldRecord } from "./hold-contract.ts";
import { recoveryHoldKey } from "./host.ts";
import {
  backup,
  canonical,
  primary,
  team,
  trial,
} from "./incident-escalation-fixture.ts";
import { ApprovalReminder } from "./incident-escalation.ts";
import { owner, storage } from "./incident-fixture.ts";
import { journalKey, rollbackRecoveryKey } from "./journal.ts";
import { agent, human } from "./signed-fixture.ts";

export type ReminderContract<
  T extends Brand.Brand<"ApprovalReminderId"> = typeof ApprovalReminder.Type.id,
> = T;

const reminder = Schema.fromJsonString(ApprovalReminder);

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
      for (const delivery of deliveries) expect(delivery).toEqual(first);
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
      const extended = {
        ...staged,
        nomination: { ...nomination, until: nomination.until + 1 },
      };
      expect((yield* Effect.flip(poll(() => extended, restarted))).status).toBe(
        403,
      );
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
            requestedAt: nomination.requestedAt - 1,
          },
        },
        {
          ...staged,
          nomination: { ...nomination, requestedAt: nomination.due },
        },
        {
          ...staged,
          nomination: {
            ...nomination,
            primary: { ...nomination.primary, approver: human },
          },
        },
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
      const self = yield* canonical({
        ...nomination.primary,
        approver: nomination.primary.hold.order.operator,
      });
      yield* refuse(
        () => ({
          ...staged,
          consent: self,
          nomination: { ...nomination, backup: human },
          inbox: { ...inbox, recipient: human },
        }),
        yield* request(human),
      );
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
      for (const revised of [
        { ...staged, nomination: { ...nomination, due: nomination.due + 1 } },
        {
          ...staged,
          nomination: { ...nomination, until: nomination.until + 1 },
        },
        { ...staged, stagedAt: staged.stagedAt - 1 },
      ])
        yield* refuse(() => (db.inTransaction ? revised : staged));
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
      const { appliedAt } = staged.inbox.registration;
      for (const changes of [
        { actor: backup },
        { recordedAt: appliedAt - 1 },
        { recordedAt: appliedAt },
        { authority: { ...hold.authority, expires: nomination.until - 1 } },
        {
          authority: {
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
        },
      ]) {
        const revised = yield* Schema.decodeEffect(HoldRecord)({
          ...hold,
          ...changes,
        });
        const consent = yield* canonical({ ...replacement, hold: revised });
        const primary = { ...nomination.primary, hold: revised };
        store.transactionSync(() => store.kv.put(recoveryHoldKey, revised));
        yield* refuse(() => ({
          ...staged,
          nomination: {
            ...nomination,
            primary,
            requestedAt: revised.recordedAt,
          },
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
        [journalKey("Observe", operation), {}],
        [journalKey("Request", operation), undefined],
        [journalKey("Approve", operation), undefined],
        ["original", undefined],
        [
          "original",
          {
            generation: state.generation - 2,
            current: hash("R41"),
            currentEvidence: hash("prior"),
            previous: null,
          },
        ],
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
        [recoveryHoldKey, undefined],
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

test.each(["promotion", "rollback"] as const)(
  "a %s must have the admitted executor and still await observation",
  (action) =>
    Effect.gen(function* () {
      using db = new Database();
      const { staged, poll, refuse, clock, store, state } = yield* trial(
        db,
        action === "rollback" ? action : undefined,
      );
      yield* clock.setTime(staged.stagedAt);
      const first = yield* poll();
      const { target } = staged.inbox.registration;
      const settled = {
        _tag: "idle",
        staticScope: owner,
        generation: target.generation,
        live: target.plan.release,
        liveEvidence: target.plan.evidence,
      };
      for (const changed of [
        {
          ...state,
          executor: action === "rollback" ? backup : "service:other.access",
        },
        { ...state, live: hash("changed") },
        { ...state, failed: true },
        settled,
        {
          ...settled,
          failed: true,
          live: hash("R41"),
          liveEvidence: hash("prior"),
        },
        { ...settled, live: null, liveEvidence: undefined },
      ]) {
        store.transactionSync(() => store.kv.put("state", changed));
        yield* refuse(() => staged);
      }
      store.transactionSync(() => store.kv.put("state", state));
      expect(yield* poll()).toEqual(first);
      const takeover = {
        target,
        original: human,
        operator: backup,
        recordedAt: staged.inbox.registration.appliedAt,
        authority: staged.nomination.primary.hold.authority,
      };
      store.transactionSync(() =>
        store.kv.put(rollbackRecoveryKey(target), takeover),
      );
      if (action === "rollback") {
        expect(yield* poll()).toEqual(first);
        store.transactionSync(() =>
          store.kv.put(rollbackRecoveryKey(target), {
            ...takeover,
            original: primary,
          }),
        );
      }
      yield* refuse(() => staged);
    }).pipe(Effect.scoped, Effect.runPromise),
);
