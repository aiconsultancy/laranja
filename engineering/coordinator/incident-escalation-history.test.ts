import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { backup, primary, trial } from "./incident-escalation-fixture.ts";
import { Escalation } from "./incident-escalation.ts";
import { owner } from "./incident-fixture.ts";
import { rollbackRecoveryKey } from "./journal.ts";
import { human } from "./signed-fixture.ts";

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
      const takeover = {
        target,
        original: human,
        operator: backup,
        recordedAt: appliedAt,
        authority,
      };
      put(takeover);
      yield* refuse(() => staged);
      if (action !== "rollback") return;
      // The original executor cannot still hold Admin under the takeover
      // version, which must also nominate this exact successor.
      const current = {
        at: appliedAt,
        policyVersion: staged.policyVersion,
        rules,
      };
      const historical = (fact: unknown) => ({
        ...staged,
        history: [...staged.history, fact],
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
      for (const invalid of [
        { ...valid, rollbackRecovery: undefined },
        { ...valid, revoked: [] },
        {
          ...valid,
          rollbackRecovery: { ...rollbackRecovery, successor: primary },
        },
        {
          ...valid,
          rollbackRecovery: { ...rollbackRecovery, expires: appliedAt },
        },
        { ...valid, revoked: [human, backup] },
      ])
        yield* refuse(() => historical({ ...fact, rules: invalid }));
      const corroborated = yield* Schema.decodeUnknownEffect(Escalation)(
        historical(fact),
      );
      // A replacement history cannot change the prior assignment. A separate
      // operator record corroborating this takeover can support it.
      expect((yield* Effect.flip(poll(() => corroborated))).status).toBe(403);
      expect(
        yield* poll(() => corroborated, store, undefined, corroborated),
      ).toEqual(first);
      put({ ...accepted, original: primary });
      yield* refuse(() => corroborated);
      put({ ...accepted, recordedAt: appliedAt + 1 });
      yield* refuse(() => historical({ ...fact, at: appliedAt + 1 }));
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
    ] as const) {
      store.transactionSync(() => store.kv.put(key, value));
      yield* refuse(() => staged);
      db.run("DELETE FROM kv WHERE key=?", [key]);
    }
    expect(yield* poll()).toEqual(saved);
  }).pipe(Effect.scoped, Effect.runPromise));
