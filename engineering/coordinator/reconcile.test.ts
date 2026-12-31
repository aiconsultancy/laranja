import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import { advance, manifestKey, pointerKey } from "./desired.ts";
import { Generation, ReleaseId, Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import {
  access,
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const json = (response: Pick<Response, "json">) =>
  Effect.promise<unknown>(() => response.json());

const provider = Effect.fnUntraced(function* (host: CoordinatorRuntime) {
  const namespace = yield* host.provider;
  const response = yield* Effect.promise(() =>
    namespace.get(namespace.idFromName(scope)).fetch("https://provider.test/"),
  );
  expect(response.status).toBe(200);
  return yield* json(response);
});

test.each([human, "service:recovery.access"])(
  "%s can acknowledge a lost switch reply after expiry and leave observation independent",
  (admin) =>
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
                put,
                recovery,
                rules,
                status,
                target,
              } = yield* access(host, keys);
              const live = Target.make({
                ...target,
                generation: Generation.make(target.generation + 1),
              });
              const reconcile = recovery(human, "Reconcile", live);
              const observe = { action: "Observe", target: live };
              const report = (principal: string) =>
                Effect.gen(function* () {
                  yield* put(scope + "/observation", {
                    target: live,
                    observer: principal,
                    observedAt: yield* Clock.currentTimeMillis,
                    healthy: true,
                  });
                });

              yield* approve;
              yield* accepted(runner, "Start", "executing");
              expect((yield* reconcile).status).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(503);
              expect(yield* provider(host)).toEqual({
                target: live,
                attempts: 1,
                switches: 1,
              });
              yield* host.restart;
              yield* report(observer);
              expect((yield* post(observer, observe)).status).toBe(409);

              const expired = {
                ...rules,
                revoked: [observer],
                expiries: rules.expiries.map((row) =>
                  row.principal === runner || row.principal === reviewer
                    ? { ...row, expires: 1 }
                    : row,
                ),
              };
              yield* configure({
                ...expired,
                delegations: rules.delegations.map((row) => ({
                  ...row,
                  agent: human,
                  generation: live.generation,
                })),
              });
              expect((yield* reconcile).status).toBe(403);
              yield* configure({
                ...expired,
                policy: {
                  ...expired.policy,
                  changeScope: { organizationId: "example", projectId: "app" },
                  members: [
                    ...expired.policy.members,
                    { principal: agent, team: "ops" },
                  ],
                },
              });
              expect(yield* status(runner, "Deliver")).toBe(403);
              expect((yield* recovery(agent, "Reconcile", live)).status).toBe(
                403,
              );
              expect(
                (yield* post(
                  human,
                  { action: "Reconcile", target: live },
                  Scope.make("example/other/production"),
                  undefined,
                  "/_recovery",
                )).status,
              ).toBe(403);
              expect(
                (yield* post(
                  human,
                  { action: "Reconcile", target: live, healthy: true },
                  scope,
                  undefined,
                  "/_recovery",
                )).status,
              ).toBe(400);
              expect((yield* recovery(human, "Reconcile", target)).status).toBe(
                409,
              );
              expect(
                (yield* recovery(
                  human,
                  "Reconcile",
                  Target.make({
                    ...live,
                    plan: {
                      ...live.plan,
                      release: ReleaseId.make("different"),
                    },
                  }),
                )).status,
              ).toBe(409);

              const bucket = yield* host.bucket;
              const manifest = manifestKey(live);
              const original = yield* Effect.promise(() =>
                bucket.get(manifest),
              );
              if (!original)
                return yield* Effect.die("Missing staged manifest");
              const bytes = yield* Effect.promise(() => original.text());
              yield* Effect.promise(() => bucket.put(manifest, bytes + "\n"));
              expect((yield* reconcile).status).toBe(409);
              yield* Effect.promise(() => bucket.put(manifest, bytes));

              const versions = Effect.gen(function* () {
                const store = yield* host.bucket;
                const entries = yield* Effect.all(
                  [
                    Effect.promise(() => store.head(pointerKey(scope))),
                    Effect.promise(() => store.head(manifest)),
                  ],
                  { concurrency: 2 },
                );
                return entries.map((entry) => entry?.version);
              });
              if (admin !== human)
                yield* configure({
                  ...expired,
                  policy: {
                    ...expired.policy,
                    changeScope: {
                      organizationId: "example",
                      projectId: "app",
                    },
                    members: [
                      ...expired.policy.members,
                      { principal: admin, team: "ops" },
                    ],
                  },
                  expiries: [
                    ...expired.expiries,
                    {
                      principal: admin,
                      expires: (yield* Clock.currentTimeMillis) + 600_000,
                    },
                  ],
                });
              const before = yield* versions;
              const checkReply = Effect.gen(function* () {
                const response = yield* recovery(admin, "Reconcile", live);
                expect(response.status).toBe(200);
                expect(yield* json(response)).toEqual({
                  result: "awaiting-observation",
                  target: live,
                });
              });
              yield* checkReply;
              yield* host.restart;
              yield* checkReply;
              expect(yield* versions).toEqual(before);
              expect(yield* provider(host)).toEqual({
                target: live,
                attempts: 1,
                switches: 1,
              });
              expect((yield* post(observer, observe)).status).toBe(403);

              // A policy rotation cannot make the original requester independent.
              const expires = (yield* Clock.currentTimeMillis) + 600_000;
              const rotate = (principal: string) =>
                configure({
                  ...expired,
                  observer: principal,
                  policy: {
                    ...expired.policy,
                    members: expired.policy.members.filter(
                      (member) => member.principal !== agent,
                    ),
                  },
                  delegations: [],
                  expiries: [
                    ...expired.expiries,
                    ...(principal === agent ? [] : [{ principal, expires }]),
                  ],
                });
              yield* rotate(agent);
              yield* report(agent);
              expect(yield* json(yield* post(agent, observe))).toEqual({
                reason: "self",
              });
              const replacement = "service:replacement.access";
              yield* rotate(replacement);
              yield* report(replacement);
              const settled = yield* post(replacement, observe);
              expect(settled.status).toBe(200);
              expect(yield* json(settled)).toMatchObject({
                result: "verified",
                actor: replacement,
                generation: live.generation,
              });
              expect((yield* reconcile).status).toBe(409);
            }),
          keys.jwks,
          undefined,
          "lose-provider-reply",
        );
      }),
    ),
  30000,
);

test.each([
  "external switch",
  "external without desired",
  "external after manifest",
  "acknowledged delivery",
])(
  "reconciliation requires durable intent and preserves the observation window (%s)",
  (scenario) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const { accepted, approve, post, put, recovery, status, target } =
                yield* access(host, keys);
              yield* approve;
              yield* accepted(runner, "Start", "executing");
              const live = Target.make({
                ...target,
                generation: Generation.make(target.generation + 1),
              });
              const reconcile = recovery(human, "Reconcile", live);
              if (scenario !== "acknowledged delivery") {
                // Establish exact external state independently of the journaled delivery.
                const bucket = yield* host.bucket;
                if (scenario !== "external without desired") {
                  const interrupted = scenario === "external after manifest";
                  expect(
                    yield* advance(
                      bucket,
                      null,
                      live,
                      interrupted,
                      Effect.void,
                    ),
                  ).toBe(interrupted ? "interrupted" : "ready");
                }
                const desired = Effect.gen(function* () {
                  const store = yield* host.bucket;
                  return yield* Effect.forEach(
                    [pointerKey(scope), manifestKey(live)],
                    (key) =>
                      Effect.promise(() => store.head(key)).pipe(
                        Effect.map((row) => row?.version),
                      ),
                  );
                });
                const before = yield* desired;
                const namespace = yield* host.provider;
                const body = yield* Schema.encodeEffect(
                  Schema.fromJsonString(Schema.Unknown),
                )({ previous: null, target: live });
                const switched = yield* Effect.promise(() =>
                  namespace
                    .get(namespace.idFromName(scope))
                    .fetch("https://provider.test/", { method: "POST", body }),
                );
                expect(switched.status).toBe(200);
                expect((yield* reconcile).status).toBe(409);
                expect(yield* status(runner, "Deliver")).toBe(409);
                expect(yield* desired).toEqual(before);
                yield* host.restart;
                expect((yield* reconcile).status).toBe(409);
                expect(yield* status(runner, "Deliver")).toBe(409);
                expect(yield* desired).toEqual(before);
                expect(yield* provider(host)).toEqual({
                  target: live,
                  attempts: 1,
                  switches: 1,
                });
                return;
              }
              expect((yield* reconcile).status).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(200);
              yield* put(scope + "/observation", {
                target: live,
                observer,
                observedAt: yield* Clock.currentTimeMillis,
                healthy: true,
              });
              yield* Effect.sleep("10 millis");
              const reconciled = yield* reconcile;
              expect(reconciled.status).toBe(200);
              expect(yield* json(reconciled)).toEqual({
                result: "awaiting-observation",
                target: live,
              });
              const observed = yield* post(observer, {
                action: "Observe",
                target: live,
              });
              expect(observed.status).toBe(200);
              expect(yield* json(observed)).toMatchObject({
                result: "verified",
                actor: observer,
              });
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test(
  "an unexplained switch during Deliver leaves only the first manifest",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            yield* client.approve;
            yield* client.accepted(runner, "Start", "executing");
            const live = Target.make({
              ...client.target,
              generation: Generation.make(1),
            });
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(json));
            const before = yield* inspect;
            yield* client.put(
              scope + "/approval-fault",
              "switch-after-manifest",
            );
            expect(yield* client.status(runner, "Deliver")).toBe(409);
            yield* host.restart;
            expect(yield* provider(host)).toEqual({
              attempts: 1,
              switches: 1,
              target: live,
            });
            const store = yield* host.bucket;
            expect(
              yield* Effect.promise(() => store.head(manifestKey(live))),
            ).not.toBeNull();
            expect(
              yield* Effect.promise(() => store.head(pointerKey(scope))),
            ).toBeNull();
            expect(
              (yield* client.recovery(human, "Reconcile", live)).status,
            ).toBe(409);
            expect(yield* inspect).toEqual(before);
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30_000,
);
