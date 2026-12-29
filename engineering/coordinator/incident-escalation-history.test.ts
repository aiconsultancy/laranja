import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { backup, primary, trial } from "./incident-escalation-fixture.ts";
import { Escalation } from "./incident-escalation.ts";
import { owner } from "./incident-fixture.ts";
import {
  JournalEntry,
  journalKey,
  projectionLimit,
  rollbackRecoveryKey,
} from "./journal.ts";
import { human, runner } from "./signed-fixture.ts";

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

test("only an authenticated poll replays the journal, once in the delivery transaction", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, clock, store } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const scans: boolean[] = [];
    const source = {
      ...store,
      kv: {
        ...store.kv,
        list: (options: Parameters<typeof store.kv.list>[0]) => {
          if (options.prefix === "order:") scans.push(db.inTransaction);
          return store.kv.list(options);
        },
      },
    };
    const unsigned = new Request("https://coordinator.example.org");
    expect((yield* Effect.flip(poll(undefined, source, unsigned))).status).toBe(
      403,
    );
    for (const at of [staged.stagedAt - 1, staged.nomination.until]) {
      yield* clock.setTime(at);
      expect((yield* Effect.flip(poll(undefined, source))).status).toBe(403);
    }
    yield* clock.setTime(staged.stagedAt);
    const { inbox } = staged;
    const { registration } = inbox;
    for (const actor of [human, primary, backup]) {
      const rules = { ...registration.rules, revoked: [actor] };
      const current = () => ({
        ...staged,
        inbox: { ...inbox, registration: { ...registration, rules } },
      });
      expect((yield* Effect.flip(poll(current, source))).status).toBe(403);
    }
    // The summary already observed expiry. A rewind before preparation
    // must not reopen the window, even if every later sample is in time.
    const expiry = staged.nomination.primary.hold.order.expires;
    const samples: number[] = [];
    const rewind = {
      ...clock,
      currentTimeMillisUnsafe: () => {
        if (!db.inTransaction) return staged.stagedAt;
        const now = samples.length ? staged.stagedAt : expiry;
        samples.push(now);
        return now;
      },
    };
    expect(
      (yield* Effect.flip(
        poll(undefined, source, undefined, undefined, rewind),
      )).status,
    ).toBe(403);
    expect(samples).toEqual([expiry, staged.stagedAt]);
    expect(scans).toEqual([]);
    yield* poll(undefined, source);
    expect(scans).toEqual([true]);
    // The final sample still decides delivery if replay crosses the
    // backup deadline or the clock regresses within the active window.
    for (const end of [staged.nomination.until, staged.stagedAt]) {
      const before = scans.length;
      const time = {
        ...clock,
        currentTimeMillisUnsafe: () =>
          scans.length === before ? staged.stagedAt + 1 : end,
      };
      expect(
        (yield* Effect.flip(
          poll(undefined, source, undefined, undefined, time),
        )).status,
      ).toBe(403);
      expect(scans.length).toBe(before + 1);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("cancelled reservations span pages and policies with matching times and grants", () =>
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
    const cancellations = projectionLimit + 1;
    // The first cancelled reservation reached Approve. Its recheck still
    // uses one candidate fact and one policy row.
    const rows = 2 * cancellations + 1;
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
        if (i === 0)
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
  }).pipe(Effect.scoped, Effect.runPromise));
