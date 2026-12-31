import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import { Generation, ReleaseId, Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { HistoryRow } from "./journal.ts";
import { readHistory, rebuild } from "./projection.ts";
import { withRuntime } from "./runtime.ts";
import {
  access,
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const decodeRows = Schema.decodeUnknownEffect(Schema.Array(HistoryRow), {
  onExcessProperty: "error",
});
const rows = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return yield* decodeRows(yield* Effect.promise(() => response.json()));
});

test(
  "history and reconstruction require a current direct admin and the exact journalled target",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                accepted,
                approve,
                configure,
                post,
                recovery,
                rules,
                target,
                untouched,
              } = yield* access(host, keys);
              const live = Target.make({
                ...target,
                generation: Generation.make(1),
              });
              const wrongPlan = Target.make({
                ...live,
                plan: {
                  ...live.plan,
                  release: ReleaseId.make("other-release"),
                },
              });
              const wrongOperation = Target.make({
                ...live,
                operation: Target.fields.operation.make("invented"),
              });
              const anotherScope = Scope.make("example/second/production");
              const denied = (who: string, action: string, selected = live) =>
                recovery(who, action, selected).pipe(
                  Effect.map((response) => response.status),
                );
              expect(yield* denied(human, "Rebuild")).toBe(409);
              yield* approve;
              expect(yield* denied(human, "Rebuild")).toBe(409);
              yield* accepted(runner, "Start", "executing");
              for (const action of ["History", "Rebuild"]) {
                expect(yield* denied(human, action, target)).toBe(409);
                expect(yield* denied(human, action, wrongOperation)).toBe(409);
                expect(yield* denied(human, action, wrongPlan)).toBe(409);
                expect(yield* denied(reviewer, action)).toBe(403);
                expect(yield* denied(agent, action)).toBe(403);
                expect(yield* denied(runner, action)).toBe(403);
                expect(
                  yield* denied(human, action, {
                    ...live,
                    scope: anotherScope,
                  }),
                ).toBe(403);
                const request = { action, target: live };
                expect(
                  (yield* post(
                    human,
                    request,
                    anotherScope,
                    undefined,
                    "/_recovery",
                  )).status,
                ).toBe(403);
              }
              expect(yield* denied(human, "Cancel")).toBe(400);
              const staleAssertion = yield* keys.token(human, { exp: 1 });
              const staleBody = yield* Schema.encodeEffect(
                Schema.fromJsonString(Schema.Unknown),
              )({ action: "Rebuild", target: live });
              expect(
                (yield* host.request(
                  scope,
                  new Request("https://coordinator.test/_recovery", {
                    method: "POST",
                    body: staleBody,
                    headers: { "Cf-Access-Jwt-Assertion": staleAssertion },
                  }),
                )).status,
              ).toBe(403);
              yield* configure({
                ...rules,
                delegations: rules.delegations.map((row) => ({
                  ...row,
                  agent: human,
                  generation: live.generation,
                })),
              });
              expect(yield* denied(human, "History")).toBe(403);
              expect(yield* denied(human, "Rebuild")).toBe(403);
              yield* configure({ ...rules, revoked: [human] });
              expect(yield* denied(human, "History")).toBe(403);
              expect(yield* denied(human, "Rebuild")).toBe(403);
              yield* configure({
                ...rules,
                policy: {
                  ...rules.policy,
                  changeScope: { organizationId: "example", projectId: "app" },
                  members: [
                    ...rules.policy.members,
                    { principal: agent, team: "ops" },
                  ],
                },
              });
              expect(yield* denied(agent, "Rebuild")).toBe(403);
              expect(yield* denied(agent, "History")).toBe(403);
              expect(yield* denied(human, "History")).toBe(409);
              expect(
                yield* rows(yield* recovery(human, "Rebuild", live)),
              ).toHaveLength(3);
              yield* untouched;
            }),
          keys.jwks,
        );
      }),
    ),
  30_000,
);

test(
  "signed reconstruction repairs stale, corrupt and missing D1 history from the scoped journal",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                accepted,
                approve,
                post,
                put,
                recovery,
                run,
                target,
                untouched,
              } = yield* access(host, keys);
              const live = Target.make({
                ...target,
                generation: Generation.make(1),
              });
              const query = (action: "History" | "Rebuild") =>
                recovery(human, action, live);
              yield* approve;
              yield* accepted(runner, "Start", "executing");
              const expected = yield* decodeRows(
                [
                  {
                    position: 1,
                    generation: 0,
                    result: "reserved",
                    actor: agent,
                    delegator: human,
                  },
                  {
                    position: 2,
                    generation: 0,
                    result: "approved",
                    actor: reviewer,
                    delegator: null,
                  },
                  {
                    position: 3,
                    generation: 1,
                    result: "executing",
                    actor: runner,
                    delegator: null,
                  },
                ].map((row) => ({
                  ...row,
                  operation: live.operation,
                  plan: live.plan,
                })),
              );
              expect(yield* rows(yield* query("Rebuild"))).toEqual(expected);
              expect(yield* rows(yield* query("History"))).toEqual(expected);
              yield* untouched;

              const db = yield* host.database;
              const other = Scope.make("example/second/production");
              const otherRows = yield* decodeRows([
                {
                  position: 1,
                  generation: 4,
                  result: "executing",
                  actor: runner,
                  delegator: null,
                  operation: "other-promotion",
                  plan: live.plan,
                },
              ]);
              yield* rebuild(db, other, otherRows);
              yield* Effect.promise(() =>
                db
                  .prepare(
                    "UPDATE release_history SET actor = ? WHERE scope = ? AND position = ?",
                  )
                  .bind(reviewer, scope, 1)
                  .run(),
              );
              expect((yield* query("History")).status).toBe(409);
              expect(yield* rows(yield* query("Rebuild"))).toEqual(expected);
              yield* Effect.promise(() =>
                db
                  .prepare(
                    "UPDATE release_history SET plan = ? WHERE scope = ? AND position = ?",
                  )
                  .bind("{", scope, 1)
                  .run(),
              );
              expect((yield* query("History")).status).toBe(409);
              expect(yield* readHistory(db, other)).toEqual(otherRows);

              yield* host.restart;
              expect((yield* query("History")).status).toBe(409);
              expect(yield* rows(yield* query("Rebuild"))).toEqual(expected);
              const restartedDb = yield* host.database;
              expect(yield* readHistory(restartedDb, other)).toEqual(otherRows);
              yield* Effect.promise(() =>
                restartedDb.exec("DROP TABLE release_history"),
              );
              expect((yield* query("History")).status).toBe(409);
              expect(yield* rows(yield* query("Rebuild"))).toEqual(expected);
              expect(yield* readHistory(restartedDb, other)).toEqual([]);
              yield* untouched;

              expect((yield* run(runner, "Deliver")).status).toBe(200);
              yield* put(scope + "/observation", {
                target: live,
                observer,
                observedAt: yield* Clock.currentTimeMillis,
                healthy: true,
              });
              expect(
                (yield* post(observer, { action: "Observe", target: live }))
                  .status,
              ).toBe(200);
              expect((yield* query("History")).status).toBe(409);
              const repaired = yield* rows(yield* query("Rebuild"));
              const observed = yield* Schema.decodeEffect(HistoryRow)({
                position: 4,
                generation: 1,
                result: "verified",
                actor: observer,
                delegator: null,
                operation: live.operation,
                plan: live.plan,
              });
              expect(repaired).toEqual([...expected, observed]);
              expect(yield* rows(yield* query("History"))).toEqual(repaired);
            }),
          keys.jwks,
        );
      }),
    ),
  30_000,
);
