import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { Policy, verifier } from "../../src/hosts/access.ts";
import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { recoveryClock } from "./hold-clock.ts";
import { identities } from "./identity-fixture.ts";
import { authenticatedActor } from "./identity.ts";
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

test.each(["pending", "healthy", "failed", "reserved", "approved", "untimed"])(
  "the signed environment retains a write hold without the gateway (observation %s)",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                post,
                put,
                approve,
                accepted,
                status,
                target,
                rules,
                configure,
              } = yield* access(host, keys);
              const other = "user:backup";
              yield* configure({
                ...rules,
                policy: {
                  ...rules.policy,
                  members: [
                    ...rules.policy.members,
                    { principal: other, team: "ops" },
                  ],
                },
                expiries: [
                  ...rules.expiries,
                  {
                    principal: other,
                    expires: (yield* Clock.currentTimeMillis) + 600000,
                  },
                ],
              });
              yield* approve;
              yield* accepted(runner, "Start", "executing");
              const live = { ...target, generation: 1 };
              const control = yield* host.control;
              const policy = yield* Effect.promise(() =>
                control.head(scope + "/rules"),
              );
              if (!policy) return yield* Effect.die("missing policy");
              const now = yield* Clock.currentTimeMillis;
              const order = {
                target: live,
                deployment: "11111111-2222-3333-4444-111111111111",
                approval: "a".repeat(64),
                operator: human,
                policyVersion: policy.version,
                expires: now + 120000,
              };
              const stage = (value: unknown) =>
                put(scope + "/recovery-hold", value);
              const hold = (value: unknown = order, who: string = human) =>
                post(who, value, scope, undefined, "/_hold");
              yield* stage(order);
              expect((yield* hold()).status).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(200);
              if (phase !== "pending") {
                yield* put(scope + "/observation", {
                  target: live,
                  observer,
                  healthy: phase !== "failed",
                  observedAt: yield* Clock.currentTimeMillis,
                });
                expect(
                  (yield* post(observer, { action: "Observe", target: live }))
                    .status,
                ).toBe(200);
              }
              for (const who of [agent, reviewer, observer, runner, other])
                expect((yield* hold(order, who)).status).toBe(403);
              expect(
                (yield* hold({ ...order, operator: reviewer })).status,
              ).toBe(403);
              for (const [invalid, code] of [
                [{ ...order, expires: now }, 403],
                [{ ...order, policyVersion: "former" }, 403],
                [{ ...order, target }, 409],
                [{ ...order, target: { ...live, operation: "other" } }, 409],
                [{ ...order, execute: true }, 403],
              ] as const) {
                yield* stage(invalid);
                expect((yield* hold(invalid)).status).toBe(code);
              }
              for (const operator of [agent, reviewer]) {
                const alternate = { ...order, operator };
                yield* stage(alternate);
                expect((yield* hold(alternate, operator)).status).toBe(403);
              }
              if (
                phase === "reserved" ||
                phase === "approved" ||
                phase === "untimed"
              ) {
                const successor = yield* access(
                  host,
                  keys,
                  Generation.make(1),
                  Target.fields.operation.make("successor"),
                );
                if (phase === "approved") yield* successor.approve;
                else yield* successor.accepted(agent, "Request", "reserved");
                const latest = yield* Effect.promise(() =>
                  control.head(scope + "/rules"),
                );
                if (!latest)
                  return yield* Effect.die("missing successor policy");
                order.policyVersion = latest.version;
              }
              yield* stage(order);
              const first = yield* hold();
              expect(first.status).toBe(200);
              const record = yield* Effect.promise<unknown>(() => first.json());
              expect(record).toMatchObject({ order, actor: human });
              yield* host.restart;
              const retry = yield* hold();
              expect(retry.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => retry.json()),
              ).toEqual(record);
              const encoded = yield* Schema.encodeEffect(
                Schema.fromJsonString(Schema.Unknown),
              )(order);
              const reopened = yield* host.control;
              for (const altered of [
                "\uFEFF" + encoded,
                encoded + " ",
                encoded.replace("{", "{ "),
              ]) {
                yield* Effect.promise(() =>
                  reopened.put(scope + "/recovery-hold", altered),
                );
                expect((yield* hold()).status).toBe(403);
                const token = yield* keys.token(human);
                const response = yield* host.request(
                  scope,
                  new Request("https://coordinator.test/_hold", {
                    method: "POST",
                    body: altered,
                    headers: { "Cf-Access-Jwt-Assertion": token },
                  }),
                );
                expect(response.status).toBe(403);
              }
              const changed = { ...order, approval: "b".repeat(64) };
              yield* stage(changed);
              expect((yield* hold(changed)).status).toBe(409);
              yield* stage(order);
              yield* configure({ ...rules, revoked: [human] });
              expect((yield* hold()).status).toBe(403);
              const latest = yield* host.control;
              yield* Effect.promise(() =>
                latest.delete(scope + "/recovery-hold"),
              );
              yield* host.restart;
              yield* put(scope + "/observation", {
                target: live,
                observer,
                healthy: true,
                observedAt: yield* Clock.currentTimeMillis,
              });
              for (const [who, action] of [
                [runner, "Deliver"],
                [agent, "Request"],
                [runner, "Start"],
                [human, "Rollback"],
                [observer, "Observe"],
              ] as const) {
                const result = yield* post(who, {
                  action,
                  target: who === observer ? live : target,
                });
                expect(result.status).toBe(409);
                expect(result.headers.get("Cache-Control")).toBe("no-store");
              }
              for (const path of [
                "/_environment",
                "/_status",
                "/_import-status",
                "/_recovery",
                "/_handover",
                "/_handover-approval",
                "/_handover-receipt",
                "/_platform",
                "/_observation",
                "/other",
              ]) {
                expect(
                  (yield* post(
                    agent,
                    { action: "Request", target },
                    scope,
                    undefined,
                    path,
                  )).status,
                ).toBe(409);
              }
              const serving = yield* post(
                agent,
                {},
                scope,
                undefined,
                "/_serving",
              );
              expect(serving.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => serving.json()),
              ).toMatchObject({
                generation: live.generation,
                current: live.plan.release,
                currentEvidence: live.plan.evidence,
              });
            }),
          keys.jwks,
          undefined,
          phase === "untimed" ? "untimed-hold" : "hold",
        );
      }),
    ),
  30000,
);

test("recovery requires a monotone clock inside the signed issued-at and not-before window", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* identities();
      const policy = yield* Schema.decodeEffect(Policy)({
        issuer: keys.issuer,
        audience: keys.audience,
        members: [],
        grants: [],
      });
      const verify = verifier({
        [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
      });
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const start = (now - 10) * 1000;
      const end = (now + 3600) * 1000;
      for (const claims of [
        { iat: now - 10 },
        { iat: now - 60, nbf: now - 10 },
      ]) {
        const token = yield* keys.token(human, { ...claims, exp: end / 1000 });
        const { sessionActiveAt } = yield* authenticatedActor(
          policy,
          new Request("https://coordinator.test", {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
          verify,
        );
        const source = yield* TestClock.make();
        const valid = Effect.fnUntraced(function* (
          samples: readonly number[],
          checkedAt: number,
          recordedAt: number,
        ) {
          const check = recoveryClock(source, 0);
          for (const sample of samples) {
            yield* source.setTime(sample);
            yield* check.clock.currentTimeMillis;
          }
          return check.validAt(sessionActiveAt, checkedAt, recordedAt);
        });
        expect(yield* valid([], start, start)).toBe(false);
        expect(yield* valid([start], start, start)).toBe(true);
        expect(yield* valid([start - 1], start, start)).toBe(false);
        expect(yield* valid([start + 1], start, start)).toBe(false);
        expect(yield* valid([start + 1, start], start + 1, start + 1)).toBe(
          false,
        );
        expect(yield* valid([start], start + 1, start)).toBe(false);
        expect(yield* valid([start], start, end - 1)).toBe(true);
        expect(yield* valid([start], start, end)).toBe(false);
      }
    }).pipe(Effect.scoped),
  ));

test("a fresh assertion cannot hide a rewind during the signing key lookup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* identities();
      const policy = yield* Schema.decodeEffect(Policy)({
        issuer: keys.issuer,
        audience: keys.audience,
        members: [],
        grants: [],
      });
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const token = yield* keys.token(human, { iat: now - 60, exp: now + 600 });
      for (const rewind of [false, true]) {
        const source = yield* TestClock.make();
        yield* source.setTime((now + 90) * 1000);
        const check = recoveryClock(source, 0);
        const run = Effect.runPromiseWith(yield* Effect.context<never>());
        const verify = verifier(
          {
            [customFetch]: () =>
              run(
                (rewind ? source.setTime(now * 1000) : Effect.void).pipe(
                  Effect.as(new Response(keys.jwks)),
                ),
              ),
          },
          "tracked",
        );
        const { sessionActiveAt } = yield* authenticatedActor(
          policy,
          new Request("https://coordinator.test", {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
          verify,
        ).pipe(Effect.provideService(Clock.Clock, check.clock));
        expect(sessionActiveAt(now * 1000)).toBe(true);
        expect(sessionActiveAt((now + 90) * 1000)).toBe(true);
        const at = yield* source.currentTimeMillis;
        expect(at).toBe((rewind ? now : now + 90) * 1000);
        expect(check.validAt(sessionActiveAt, at, at)).toBe(!rewind);
      }
    }).pipe(Effect.scoped),
  ));
