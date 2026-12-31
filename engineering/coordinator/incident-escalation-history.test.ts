import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { backup, primary, trial } from "./incident-escalation-fixture.ts";
import { Escalation } from "./incident-escalation.ts";
import { owner } from "./incident-fixture.ts";
import { JournalEntry, journalKey, rollbackRecoveryKey } from "./journal.ts";
import { human, reviewer, runner } from "./signed-fixture.ts";

test.each(["promotion", "rollback"] as const)(
  "a %s must have the admitted executor and still await observation",
  (action) =>
    Effect.gen(function* () {
      using db = new Database();
      const { staged, poll, refuse, clock, store, state, start, startKey } =
        yield* trial(db, action === "rollback" ? action : undefined);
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
      const { rules, appliedAt } = staged.inbox.registration;
      const { authority } = staged.nomination.primary.hold;
      const put = (changes: unknown) =>
        store.transactionSync(() =>
          store.kv.put(rollbackRecoveryKey(target), changes),
        );
      const recordedAt = appliedAt - 50;
      const takeover = {
        target,
        original: human,
        operator: backup,
        recordedAt,
        authority,
      };
      if (action === "rollback") {
        const retry = yield* Schema.decodeEffect(Escalation)({
          ...staged,
          dispatch: { ...staged.dispatch, policyVersion: "retry", rules },
        });
        expect(yield* poll(() => retry, store, undefined, retry)).toEqual(
          first,
        );
      }
      put(takeover);
      yield* refuse(() => staged);
      if (action !== "rollback") return;
      // The original executor cannot still hold Admin under the takeover
      // version, which must also nominate this exact successor.
      const current = {
        at: recordedAt,
        policyVersion: staged.policyVersion,
        rules,
      };
      type Fact = (typeof Escalation.Encoded.history)[number];
      const recheckedAt = appliedAt - 2;
      const historical = (fact: Fact, dispatch = fact) => ({
        ...staged,
        history: [...staged.history, fact],
        dispatch: {
          ...staged.dispatch,
          actor: backup,
          policyVersion: dispatch.policyVersion,
          rules: dispatch.rules,
          beforeAcknowledge: { ...dispatch, at: recheckedAt },
        },
      });
      yield* refuse(() => historical(current));
      // A third-party hold operator can remain active under the takeover
      // version, as long as the original executor lost the grant.
      const currentRules = {
        ...rules,
        rollbackRecovery: {
          target,
          successor: backup,
          expires: staged.nomination.until,
        },
      };
      const replacement = yield* Schema.decodeEffect(Escalation)({
        ...historical({ ...current, rules: currentRules }),
        inbox: {
          ...staged.inbox,
          registration: { ...staged.inbox.registration, rules: currentRules },
        },
      });
      store.transactionSync(() => {
        store.kv.put("state", { ...state, executor: reviewer });
        store.kv.put(startKey, {
          ...start,
          input: { ...start.input, actor: reviewer },
        });
      });
      put({ ...takeover, original: reviewer });
      expect(
        yield* poll(() => replacement, store, undefined, replacement),
      ).toEqual(first);
      store.transactionSync(() => {
        store.kv.put("state", state);
        store.kv.put(startKey, start);
      });
      const changed = { ...authority, policyVersion: "takeover" };
      const accepted = { ...takeover, authority: changed };
      put(accepted);
      const rollbackRecovery = {
        target,
        successor: backup,
        expires: staged.nomination.until,
      };
      const valid = { ...rules, revoked: [human], rollbackRecovery };
      const fact = {
        ...current,
        policyVersion: changed.policyVersion,
        rules: valid,
      };
      // Historical authority can differ from today's observer assignment.
      for (const actor of ["service:replacement.access", rules.observer]) {
        const previous = {
          ...valid,
          observer: "service:earlier.access",
          policy: {
            ...valid.policy,
            members: valid.policy.members.map((row) =>
              row.principal === backup ? { ...row, principal: actor } : row,
            ),
          },
          expiries: valid.expiries.map((row) => {
            if (row.principal === rules.observer)
              return { ...row, principal: "service:earlier.access" };
            return row.principal === backup
              ? { ...row, principal: actor }
              : row;
          }),
          rollbackRecovery: { ...rollbackRecovery, successor: actor },
        };
        const sample = historical({ ...fact, rules: previous });
        const receipt = yield* Schema.decodeEffect(Escalation)({
          ...sample,
          dispatch: { ...sample.dispatch, actor },
        });
        put({ ...accepted, operator: actor });
        if (actor === rules.observer) yield* refuse(() => receipt);
        else
          expect(yield* poll(() => receipt, store, undefined, receipt)).toEqual(
            first,
          );
      }
      put(accepted);
      const { rollbackRecovery: _omitted, ...missing } = valid;
      const refreshed = { ...fact, policyVersion: "refreshed" };
      for (const invalid of [
        missing,
        { ...valid, revoked: [] },
        {
          ...valid,
          rollbackRecovery: { ...rollbackRecovery, successor: primary },
        },
        {
          ...valid,
          rollbackRecovery: { ...rollbackRecovery, expires: recordedAt },
        },
        { ...valid, revoked: [human, backup] },
      ]) {
        yield* refuse(() => historical({ ...fact, rules: invalid }, refreshed));
        yield* refuse(() => historical(fact, { ...refreshed, rules: invalid }));
      }
      // The takeover receipt can remain sound even though a retry can no
      // longer dispatch under that policy.
      for (const changed of [
        {
          ...valid,
          rollbackRecovery: {
            ...rollbackRecovery,
            expires: staged.dispatch.at,
          },
        },
        {
          ...valid,
          expiries: valid.expiries.map((row) =>
            row.principal === backup
              ? { ...row, expires: staged.dispatch.at }
              : row,
          ),
        },
      ])
        yield* refuse(() => historical({ ...fact, rules: changed }));
      const corroborated = yield* Schema.decodeEffect(Escalation)(
        historical(fact),
      );
      // A replacement history cannot change the prior assignment. A separate
      // operator record corroborating this takeover can support it.
      expect((yield* Effect.flip(poll(() => corroborated))).status).toBe(403);
      expect(
        yield* poll(() => corroborated, store, undefined, corroborated),
      ).toEqual(first);
      const renewed = yield* Schema.decodeEffect(Escalation)(
        historical(fact, refreshed),
      );
      expect(yield* poll(() => renewed, store, undefined, renewed)).toEqual(
        first,
      );
      const { beforeAcknowledge: check, ...sent } = renewed.dispatch;
      if (!check) return yield* Effect.die("missing recheck");
      for (const dispatch of [
        sent,
        { ...renewed.dispatch, actor: human },
        { ...renewed.dispatch, expires: recheckedAt },
        ...[
          { at: sent.at - 1 },
          { at: appliedAt + 1 },
          { policyVersion: "changed" },
          { rules: { ...valid, revoked: [human, backup] } },
          { expires: renewed.nomination.until },
        ].map((change) => ({
          ...sent,
          beforeAcknowledge: { ...check, ...change },
        })),
      ])
        yield* refuse(() => ({ ...renewed, dispatch }));
      for (const rules of [
        {
          ...valid,
          rollbackRecovery: { ...rollbackRecovery, expires: recheckedAt },
        },
        {
          ...valid,
          expiries: valid.expiries.map((row) =>
            row.principal === backup ? { ...row, expires: recheckedAt } : row,
          ),
        },
      ])
        yield* refuse(() => historical(fact, { ...refreshed, rules }));
      // The session must cover the last check, not a later clock sample
      // taken inside the transaction that acknowledges provider success.
      const justInTime = yield* Schema.decodeEffect(Escalation)({
        ...renewed,
        dispatch: { ...renewed.dispatch, expires: recheckedAt + 1 },
      });
      expect(
        yield* poll(() => justInTime, store, undefined, justInTime),
      ).toEqual(first);
      put({ ...accepted, original: primary });
      yield* refuse(() => corroborated);
      put({ ...accepted, recordedAt: appliedAt + 1 });
      yield* refuse(() => historical({ ...fact, at: appliedAt + 1 }));
      // No policy change is necessary if the original grant lapses.
      const [original] = staged.history;
      if (!original) return yield* Effect.die("expected original rollback");
      const unchanged = {
        ...rules,
        rollbackRecovery,
        expiries: rules.expiries.map((row) =>
          row.principal === human ? { ...row, expires: recordedAt } : row,
        ),
      };
      const sameVersion = { ...original, rules: unchanged };
      const takeoverAt = (at: number) => {
        put({
          ...takeover,
          recordedAt: at,
          authority: { ...authority, policyVersion: original.policyVersion },
        });
        return {
          ...historical(sameVersion),
          history: [sameVersion, { ...sameVersion, at }],
        };
      };
      const early = takeoverAt(recordedAt - 1);
      yield* refuse(() => early);
      const expired = yield* Schema.decodeEffect(Escalation)(
        takeoverAt(recordedAt),
      );
      expect(yield* poll(() => expired, store, undefined, expired)).toEqual(
        first,
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("the ordered promotion and its historical grants must agree at the recorded time", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, refuse, clock, store } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const [fact] = staged.history;
    if (!fact) return yield* Effect.die("expected history");
    for (const history of [
      [],
      [fact, fact],
      [{ ...fact, policyVersion: staged.policyVersion }],
      [{ ...fact, at: staged.inbox.registration.appliedAt + 1 }],
      [{ ...fact, rules: staged.inbox.registration.rules }],
      [{ ...fact, rules: { ...fact.rules, revoked: [primary] } }],
      [
        {
          ...fact,
          rules: {
            ...fact.rules,
            expiries: fact.rules.expiries.map((row) =>
              row.principal === human ? { ...row, expires: fact.at } : row,
            ),
          },
        },
      ],
    ])
      yield* refuse(() => ({ ...staged, history }));
    const { dispatch, ...missing } = staged;
    yield* refuse(() => missing);
    for (const changes of [
      { at: fact.at - 1 },
      { at: staged.inbox.registration.appliedAt + 1 },
      { actor: human },
      { target: staged.source },
      { expires: dispatch.at },
      { policyVersion: "replaced" },
      { beforeAcknowledge: { ...fact, at: dispatch.at } },
    ])
      yield* refuse(() => ({
        ...staged,
        dispatch: { ...dispatch, ...changes },
      }));
    for (const actor of [runner, primary, human]) {
      const rules = {
        ...fact.rules,
        expiries: fact.rules.expiries.map((row) =>
          row.principal === actor ? { ...row, expires: dispatch.at } : row,
        ),
      };
      yield* refuse(() => ({
        ...staged,
        history: [{ ...fact, rules }],
        dispatch: { ...dispatch, rules },
      }));
    }
    for (const source of [
      {
        ...staged.source,
        operation: staged.inbox.registration.target.operation,
      },
      {
        ...staged.source,
        plan: { ...staged.source.plan, release: hash("other") },
      },
    ])
      yield* refuse(() => ({ ...staged, source }));
    const saved = yield* poll();
    for (const [key, value] of [
      ["order:5", "Start:other"],
      ["Cancel:other", {}],
      ["recovery:resume-rollback:other", {}],
      ["recovery:reconcile:other", {}],
      ["refresh:other", {}],
    ] as const) {
      store.transactionSync(() => store.kv.put(key, value));
      yield* refuse(() => staged);
      db.run("DELETE FROM kv WHERE key=?", [key]);
    }
    expect(yield* poll()).toEqual(saved);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([256, 257])(
  "replay enforces its command budget across pages and policy changes (%i)",
  (count) =>
    Effect.gen(function* () {
      using db = new Database();
      const { staged, poll, refuse, clock, store } = yield* trial(db);
      yield* clock.setTime(staged.stagedAt);
      const original = yield* poll();
      const [fact] = staged.history;
      const { operation } = staged.inbox.registration.target;
      const request = yield* Schema.decodeUnknownEffect(JournalEntry)(
        store.kv.get(journalKey("Request", operation)),
      );
      if (!fact || !request.authority)
        return yield* Effect.die("missing admission");
      const authority = request.authority;
      const prior = { ...fact, at: fact.at - 2, policyVersion: "earlier" };
      const cancel = { ...fact, at: fact.at - 1 };
      const approval = yield* Schema.decodeUnknownEffect(JournalEntry)(
        store.kv.get(journalKey("Approve", operation)),
      );
      const cancellations = 126;
      // The second approval adds a real command but no extra policy use.
      // Both journals have exactly the same retained history.
      const rows = count - 3;
      const approvals = rows - 2 * cancellations;
      store.transactionSync(() => {
        for (let i = 3; i > 0; i--)
          store.kv.put("order:" + (i + rows), store.kv.get("order:" + i));
        store.kv.put("count", rows + 3);
        let position = 0;
        const append = (key: string, value: unknown) => {
          store.kv.put("order:" + ++position, key);
          store.kv.put(key, value);
        };
        for (let i = 0; i < cancellations; i++) {
          const operation = "earlier-" + i;
          const earlier = { ...request.input, operation };
          const receipt = { ...request.receipt, operation };
          const grant =
            i === 0
              ? { ...authority, policyVersion: prior.policyVersion }
              : authority;
          append("admit:" + operation, {
            input: earlier,
            receipt,
            authority: grant,
          });
          if (i < approvals)
            append("Approve:" + operation, {
              input: { ...approval.input, operation },
              receipt: { ...approval.receipt, operation },
              authority: grant,
            });
          append("Cancel:" + operation, {
            input: { ...earlier, action: { _tag: "Cancel" } },
            receipt: { ...receipt, result: "cancelled" },
            authority,
          });
        }
      });
      const tail = [
        ...Array.from({ length: 2 * (cancellations - 1) }, () => cancel),
        fact,
      ];
      const revised = yield* Schema.decodeEffect(Escalation)({
        ...staged,
        history: [prior, cancel, ...tail],
      });
      if (count > 256) {
        const reads: string[] = [];
        const source = {
          ...store,
          kv: {
            ...store.kv,
            list: (options: Parameters<typeof store.kv.list>[0]) => {
              reads.push(options.prefix);
              return store.kv.list(options);
            },
          },
        };
        expect(
          (yield* Effect.flip(poll(() => revised, source, undefined, revised)))
            .status,
        ).toBe(403);
        expect(reads).toEqual([]);
        return;
      }
      expect(yield* poll(() => revised, store, undefined, revised)).toEqual(
        original,
      );
      for (const history of [
        [prior, { ...cancel, at: fact.at + 1 }, ...tail],
        [
          { ...prior, rules: { ...prior.rules, revoked: [human] } },
          cancel,
          ...tail,
        ],
      ])
        yield* refuse(() => ({ ...staged, history }));
      store.transactionSync(() => store.kv.put("Cancel:zzz", {}));
      yield* refuse(() => revised);
    }).pipe(Effect.scoped, Effect.runPromise),
);
