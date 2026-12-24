import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance } from "./desired.ts";
import { Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { rehearse } from "./migration-fixture.ts";
import { activeCandidateKey } from "./proof.ts";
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

test(
  "delegated release rechecks the grant and the authenticated caller before replay and execution",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                post,
                approve,
                accepted,
                untouched,
                rules,
                configure,
                status,
                target,
              } = yield* access(host, keys);
              expect(
                (yield* host.request(
                  scope,
                  new Request("https://coordinator.test/"),
                )).status,
              ).toBe(405);
              expect(
                (yield* post(agent, {
                  action: "Request",
                  target,
                  allowed: true,
                  actor: human,
                })).status,
              ).toBe(400);
              expect(
                (yield* post(agent, { _tag: "Decide", input: {} })).status,
              ).toBe(400);
              expect(
                (yield* post(
                  agent,
                  { action: "Request", target },
                  Scope.make("example/other/production"),
                )).status,
              ).toBe(403);
              yield* approve;
              expect(yield* status(agent, "Start")).toBe(403);
              expect(yield* status(human, "Request")).toBe(403);
              const control = yield* host.control;
              yield* Effect.promise(() => control.delete(scope + "/rules"));
              expect(yield* status(agent, "Request")).toBe(403);
              expect(yield* status(runner, "Start")).toBe(403);
              yield* configure({
                ...rules,
                delegations: rules.delegations.map((row) => ({
                  ...row,
                  id: "replacement",
                })),
              });
              expect(yield* status(agent, "Request")).toBe(403);
              yield* configure({ ...rules, delegations: [] });
              yield* host.restart;
              expect(yield* status(agent, "Request")).toBe(403);
              expect(yield* status(runner, "Start")).toBe(403);
              yield* untouched;
              yield* accepted(human, "Cancel", "cancelled");
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test(
  "only the runner may deliver an approved revision and only the independent observer can settle it",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                post,
                put,
                target,
                approve,
                accepted,
                status,
                untouched,
                active,
                configure,
                rules,
                run,
              } = yield* access(host, keys);
              yield* approve;
              yield* host.restart;
              expect(
                (yield* post(runner, {
                  action: "Start",
                  target: { ...target, generation: 1 },
                })).status,
              ).toBe(409);
              expect(
                (yield* post(runner, {
                  action: "Start",
                  target: {
                    ...target,
                    plan: { ...target.plan, release: "other" },
                  },
                })).status,
              ).toBe(409);
              yield* put(activeCandidateKey(scope), {
                ...active,
                currentHead: "b".repeat(40),
              });
              expect(yield* status(runner, "Start")).toBe(409);
              yield* untouched;
              yield* put(activeCandidateKey(scope), active);
              yield* accepted(runner, "Start", "executing");
              expect(yield* status(agent, "Deliver")).toBe(403);
              yield* put(activeCandidateKey(scope), {
                ...active,
                compatible: false,
              });
              expect(yield* status(runner, "Deliver")).toBe(409);
              yield* untouched;
              yield* put(activeCandidateKey(scope), active);
              expect(yield* status(runner, "Deliver")).toBe(200);
              yield* host.restart;
              expect(yield* status(runner, "Deliver")).toBe(200);
              // Removing the original authority must not hide a completed switch.
              yield* configure({ ...rules, revoked: [human] });
              expect(yield* status(runner, "Deliver")).toBe(200);
              expect(yield* status(agent, "Request")).toBe(403);
              yield* configure(rules);
              const live = { ...target, generation: target.generation + 1 };
              const observe = { action: "Observe", target: live };
              expect((yield* post(runner, observe)).status).toBe(403);
              expect(
                (yield* post(observer, { ...observe, healthy: true })).status,
              ).toBe(400);
              expect((yield* post(observer, observe)).status).toBe(403);
              const report = {
                target: live,
                observer,
                observedAt: 1,
                healthy: true,
              };
              yield* put(scope + "/observation", {
                ...report,
                observedAt: (yield* Clock.currentTimeMillis) + 60_000,
              });
              expect((yield* post(observer, observe)).status).toBe(409);
              yield* put(scope + "/observation", report);
              expect((yield* post(observer, observe)).status).toBe(409);
              yield* put(scope + "/observation", {
                ...report,
                observedAt: yield* Clock.currentTimeMillis,
              });
              const settled = yield* post(observer, observe);
              expect(settled.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => settled.json()),
              ).toMatchObject({
                result: "verified",
                actor: observer,
                generation: 1,
              });
              const replay = yield* run(agent, "Request");
              expect(replay.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => replay.json()),
              ).toMatchObject({
                result: "reserved",
                actor: agent,
                delegator: human,
                generation: 0,
              });
              expect(yield* status(runner, "Deliver")).toBe(409);
              const namespace = yield* host.provider;
              const provider = yield* Effect.promise(() =>
                namespace
                  .get(namespace.idFromName(scope))
                  .fetch("https://provider.test/"),
              );
              expect(
                yield* Effect.promise<unknown>(() => provider.json()),
              ).toEqual({ attempts: 1, switches: 1, target: live });
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test(
  "expiry, revocation and replacing a policy block a pending switch across restart",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        for (const phase of ["Start", "Deliver"] as const) {
          yield* withRuntime(
            (host) =>
              Effect.gen(function* () {
                const {
                  approve,
                  accepted,
                  rules,
                  configure,
                  status,
                  untouched,
                } = yield* access(host, keys);
                yield* approve;
                if (phase === "Deliver")
                  yield* accepted(runner, "Start", "executing");
                const expired = rules.expiries.map((row) =>
                  row.principal === reviewer ? { ...row, expires: 1 } : row,
                );
                yield* configure({ ...rules, expiries: expired });
                yield* host.restart;
                expect(yield* status(runner, phase)).toBe(403);
                expect(yield* status(reviewer, "Approve")).toBe(403);
                yield* configure({ ...rules, revoked: [human] });
                expect(yield* status(runner, phase)).toBe(403);
                expect(yield* status(agent, "Request")).toBe(403);
                yield* configure({ ...rules, revoked: [agent] });
                expect(yield* status(runner, phase)).toBe(403);
                yield* configure(rules);
                expect(yield* status(runner, phase)).toBe(403);
                yield* untouched;
              }),
            keys.jwks,
          );
        }
      }),
    ),
  30000,
);

test(
  "after a pointer write, revoking the approver still prevents the provider call",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const { rules, configure, status, target, accepted } =
                yield* access(host, keys);
              yield* accepted(human, "Request", "reserved");
              yield* accepted(reviewer, "Approve", "approved");
              yield* accepted(runner, "Start", "executing");
              const live = yield* Schema.decodeEffect(Target)({
                ...target,
                generation: 1,
              });
              expect(
                yield* advance(
                  yield* host.bucket,
                  null,
                  live,
                  false,
                  Effect.void,
                ),
              ).toBe("ready");
              yield* configure({ ...rules, revoked: [reviewer] });
              yield* host.restart;
              expect(yield* status(runner, "Deliver")).toBe(403);
              const namespace = yield* host.provider;
              const response = yield* Effect.promise(() =>
                namespace
                  .get(namespace.idFromName(scope))
                  .fetch("https://provider.test/"),
              );
              expect(
                yield* Effect.promise<unknown>(() => response.json()),
              ).toEqual({ attempts: 0, switches: 0, target: null });
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test.each(["new", "interrupted"] as const)(
  "an existing release moves to one fenced coordinator and back (Pause %s)",
  (pauseMode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const fixture = yield* access(host, keys, Generation.make(17));
              yield* rehearse(host, keys, fixture, pauseMode);
            }),
          keys.jwks,
          scope,
        );
      }),
    ),
  30000,
);
