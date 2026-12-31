import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { identities } from "./identity-fixture.ts";
import { HistoryRow } from "./journal.ts";
import { withRuntime } from "./runtime.ts";
import { json, success } from "./selected-fixture.ts";
import {
  access,
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";
import { applyOrigin, readOrigin } from "./static-origin.ts";

const withServices = <E>(
  use: (
    host: Parameters<Parameters<typeof withRuntime>[0]>[0],
    keys: Effect.Success<ReturnType<typeof identities>>,
  ) => Effect.Effect<void, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime((host) => use(host, keys), keys.jwks);
    }),
  );

test.each([false, true])(
  "direct service rollback survives restart (replace operator %s)",
  (replace) =>
    withServices((host, keys) =>
      Effect.gen(function* () {
        const approver = "service:review.access";
        const successor = "service:recovery.access";
        const expires = (yield* Clock.currentTimeMillis) + 600_000;
        const promote = Effect.fnUntraced(function* (base: number) {
          const client = yield* access(
            host,
            keys,
            Generation.make(base),
            Target.fields.operation.make("promotion-" + base),
          );
          yield* client.accepted(human, "Request", "reserved");
          yield* client.accepted(reviewer, "Approve", "approved");
          yield* client.accepted(runner, "Start", "executing");
          yield* success(yield* client.run(runner, "Deliver"));
          const live = yield* Schema.decodeEffect(Target)({
            ...client.target,
            generation: base + 1,
          });
          yield* client.put(scope + "/observation", {
            observer,
            target: live,
            healthy: true,
            observedAt: yield* Clock.currentTimeMillis,
          });
          yield* success(
            yield* client.post(observer, { action: "Observe", target: live }),
          );
          return { client, live };
        });
        const first = yield* promote(0);
        const { client: candidate, live: applied } = yield* promote(1);
        const { configure, put } = candidate;
        const plan = first.live.plan;
        if (!plan.evidence)
          return yield* Effect.die("Missing retained evidence");
        const store = yield* host.bucket;
        const bundle = yield* json({
          html: Buffer.from(first.client.html).toString("base64"),
          css: null,
        });
        yield* Effect.promise(() =>
          store.put("verified/" + plan.evidence, first.client.bytes),
        );
        yield* Effect.promise(() =>
          store.put("assets/" + plan.release, bundle),
        );
        const rules = {
          ...candidate.rules,
          policy: {
            ...candidate.rules.policy,
            changeScope: { organizationId: "example", projectId: "app" },
            verifiers: [approver],
            members: [
              { principal: agent, team: "ops" },
              { principal: successor, team: "ops" },
              { principal: approver, team: "build" },
            ],
          },
          delegations: [],
          expiries: [agent, successor, approver, runner, observer].map(
            (principal) => ({ principal, expires }),
          ),
        };
        yield* host.restartWithOrigin;
        expect(
          yield* applyOrigin(yield* host.origin, null, applied, Effect.void),
        ).toBe("applied");
        yield* configure(rules);
        const rollback = yield* Schema.decodeEffect(Target)({
          ...applied,
          operation: "restore",
          plan: { ...plan, id: plan.evidence },
        });
        const restored = yield* Schema.decodeEffect(Target)({
          ...rollback,
          generation: rollback.generation + 1,
        });
        const send = (
          who: string,
          action: "Rollback" | "Deliver" | "Observe",
        ) =>
          candidate.post(who, {
            action,
            target: action === "Observe" ? restored : rollback,
          });
        for (const who of [approver, observer, runner])
          expect((yield* send(who, "Rollback")).status).toBe(403);
        const { changeScope, ...unbound } = rules.policy;
        const invalid = [
          unbound,
          {
            ...unbound,
            changeScope: { ...changeScope, projectId: "elsewhere" },
          },
        ];
        for (const policy of invalid) {
          yield* configure({ ...rules, policy });
          expect((yield* send(agent, "Rollback")).status).toBe(403);
        }
        yield* configure(rules);
        const accepted = yield* send(agent, "Rollback");
        expect(accepted.status).toBe(200);
        expect(yield* Effect.promise(() => accepted.json())).toMatchObject({
          actor: agent,
          result: "executing",
        });
        yield* host.restartWithOrigin;
        if (replace) {
          const nominated = {
            ...rules,
            rollbackRecovery: { target: restored, successor, expires },
          };
          const resume = candidate.recovery(
            successor,
            "ResumeRollback",
            restored,
          );
          yield* configure(nominated);
          expect((yield* resume).status).toBe(403);
          const delegation = {
            id: "nomination",
            delegator: "user:owner",
            team: "ops",
            generation: rollback.generation,
            plan: rollback.plan,
            agent,
            operation: rollback.operation,
            expires,
          };
          yield* configure({ ...nominated, delegations: [delegation] });
          expect((yield* send(agent, "Deliver")).status).toBe(403);
          expect((yield* resume).status).toBe(403);
          yield* configure({
            ...nominated,
            revoked: [agent],
            delegations: [{ ...delegation, agent: successor }],
          });
          expect((yield* resume).status).toBe(403);
          yield* configure({ ...nominated, revoked: [agent] });
          expect((yield* send(agent, "Deliver")).status).toBe(403);
          expect((yield* resume).status).toBe(200);
          yield* host.restartWithOrigin;
          expect((yield* resume).status).toBe(200);
        } else {
          expect((yield* send(successor, "Deliver")).status).toBe(409);
          expect((yield* send(agent, "Deliver")).status).toBe(200);
        }
        expect(yield* readOrigin(yield* host.origin, scope)).toEqual(restored);
        const current = replace ? { ...rules, revoked: [agent] } : rules;
        for (const policy of invalid) {
          yield* configure({ ...current, policy });
          for (const action of ["History", "Rebuild", "Reconcile"])
            expect(
              (yield* candidate.recovery(successor, action, restored)).status,
            ).toBe(403);
        }
        yield* configure(current);
        if (!replace)
          expect(
            (yield* candidate.recovery(successor, "Reconcile", restored))
              .status,
          ).toBe(200);
        const observe = Effect.fnUntraced(function* (who: string) {
          yield* put(scope + "/observation", {
            observer: who,
            target: restored,
            healthy: true,
            observedAt: yield* Clock.currentTimeMillis,
          });
          return (yield* send(who, "Observe")).status;
        });
        yield* configure({
          ...current,
          observer: successor,
          policy: {
            ...rules.policy,
            members: rules.policy.members.filter(
              (row) => row.principal !== successor,
            ),
          },
        });
        expect(yield* observe(successor)).toBe(409);
        yield* configure(current);
        expect(yield* observe(observer)).toBe(200);
        yield* host.restartWithOrigin;
        const observedAt = yield* Clock.currentTimeMillis;
        yield* put(scope + "/observation", {
          observer,
          target: restored,
          healthy: true,
          observedAt,
        });
        expect(
          (yield* candidate.post(
            observer,
            { target: restored, observedAt },
            scope,
            "/_observation",
          )).status,
        ).toBe(200);
        for (const action of ["Rebuild", "History"] as const) {
          const response = yield* candidate.recovery(
            successor,
            action,
            restored,
          );
          expect(response.status).toBe(200);
          const rows = yield* Schema.decodeUnknownEffect(
            Schema.Array(HistoryRow),
          )(yield* Effect.promise(() => response.json()));
          expect(rows.at(-2)).toMatchObject({
            actor: agent,
            delegator: null,
            result: "executing",
          });
          expect(rows.at(-1)).toMatchObject({
            actor: observer,
            result: "verified",
          });
        }
      }),
    ),
  30000,
);
