import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { trial } from "./incident-escalation-fixture.ts";
import { Escalation } from "./incident-escalation.ts";
import { JournalEntry, journalKey } from "./journal.ts";
import { agent, human, observer } from "./signed-fixture.ts";

test("the verified candidate and active selection must cover admission and dispatch", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, refuse, clock, store } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const original = yield* poll();
    const { dispatch } = staged;
    const [candidate] = staged.candidates;
    const [admission] = staged.history;
    if (!candidate?.selection || !admission)
      return yield* Effect.die("expected selection");
    const { selection, ...unselected } = candidate;
    const { approvedBy, selectedBy, verifiedBy } = selection;
    for (const candidates of [
      [],
      [candidate, candidate],
      [unselected],
      [candidate, { ...candidate, id: hash("other") }],
      ...[
        { id: hash("other") },
        { promotionId: hash("other") },
        { generation: candidate.generation + 1 },
        { release: hash("other") },
        { verifier: verifiedBy },
        { expires: admission.at },
        { expires: dispatch.at },
        { selection: { ...selection, approvedBy: selectedBy } },
        { selection: { ...selection, selectedBy: approvedBy } },
        { selection: { ...selection, verifiedBy: approvedBy } },
      ].map((change) => [{ ...candidate, ...change }]),
    ])
      yield* refuse(() => ({ ...staged, candidates }));

    const historical = (rules: typeof Escalation.Encoded.dispatch.rules) => ({
      ...staged,
      history: [{ ...admission, rules }],
      dispatch: { ...dispatch, rules },
    });
    const { rules } = admission;
    for (const actor of [approvedBy, selectedBy, verifiedBy]) {
      yield* refuse(() => historical({ ...rules, revoked: [actor] }));
      // Start is still valid. Only dispatch loses this grant.
      yield* refuse(() =>
        historical({
          ...rules,
          expiries: rules.expiries.map((row) =>
            row.principal === actor ? { ...row, expires: dispatch.at } : row,
          ),
        }),
      );
    }
    const { changeScope: _omitted, ...policy } = rules.policy;
    const ordinary = historical({ ...rules, policy });
    yield* refuse(() => ordinary);
    const unscoped = yield* Schema.decodeEffect(Escalation)({
      ...ordinary,
      candidates: [unselected],
    });
    expect(yield* poll(() => unscoped, store, undefined, unscoped)).toEqual(
      original,
    );
    yield* refuse(() =>
      historical({
        ...rules,
        policy: {
          ...policy,
          changeScope: { organizationId: "foreign", projectId: "shop" },
        },
      }),
    );
    const changed = {
      ...candidate,
      selection: { ...selection, sequence: selection.sequence + 1 },
    };
    expect(
      (yield* Effect.flip(poll(() => ({ ...staged, candidates: [changed] }))))
        .status,
    ).toBe(403);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an earlier delegated requester cannot become its own incident observer", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, refuse, clock, store, state } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const original = yield* poll();
    const [admission] = staged.history;
    const { target } = staged.inbox.registration;
    const key = journalKey("Request", target.operation);
    const request = yield* Schema.decodeUnknownEffect(JournalEntry)(
      store.kv.get(key),
    );
    if (!admission || !request.authority)
      return yield* Effect.die("expected admission");
    const { authority } = request;
    const { policy } = admission.rules;
    const delegated = (actor: string) => {
      const delegation = {
        agent: actor,
        delegator: human,
        team: "review",
        id: "request",
        operation: target.operation,
        generation: request.input.generation,
        plan: target.plan,
        expires: staged.nomination.until,
      };
      const rules = {
        ...admission.rules,
        observer: "service:other.access",
        delegations: [delegation],
        policy: {
          ...policy,
          members: [
            ...policy.members,
            { team: "review", principal: human },
            ...(actor === agent ? [] : [{ team: "review", principal: actor }]),
          ],
        },
      };
      store.transactionSync(() => {
        store.kv.put("state", { ...state, requester: actor });
        store.kv.put(key, {
          ...request,
          input: { ...request.input, actor },
          authority: { ...authority, delegation },
        });
      });
      return {
        ...staged,
        history: [{ ...admission, rules }],
        dispatch: { ...staged.dispatch, rules },
      };
    };
    const accepted = yield* Schema.decodeEffect(Escalation)(delegated(agent));
    expect(yield* poll(() => accepted, store, undefined, accepted)).toEqual(
      original,
    );
    const conflict = yield* Schema.decodeEffect(Escalation)(
      delegated(observer),
    );
    yield* refuse(() => conflict);
  }).pipe(Effect.scoped, Effect.runPromise));
