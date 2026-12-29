import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { SwitchReceipt } from "../../src/hosts/gateway-update-history.ts";
import {
  approve as publishPlan,
  candidate,
  expectedMutation,
  expectedReceipt,
  gatewayProvider,
  operatorDirectory,
  promotionHistory,
  retained,
} from "../../tests/gateway-lockout-fixture.ts";
import { Scope } from "./environment.ts";
import { GatewayDecision, Record } from "./hold-contract.ts";
import { identities } from "./identity-fixture.ts";
import { withRuntime } from "./runtime.ts";
import { access, human, agent, reviewer, runner } from "./signed-fixture.ts";

const backup = "user:backup";
const scope = Scope.make("studio/welcome/production");
const bind = (bundle: typeof candidate.bundle) =>
  bundle.bindings.find((item) => item.name === "ENVIRONMENT_SCOPE")?.text;

test.each(["approved", "withdrawn", "expired"])(
  "independent gateway rollback requires a separate decision on a durable hold (%s)",
  (mode) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      const directory = yield* operatorDirectory;
      publishPlan(directory);
      const provider = gatewayProvider();
      const promotion = yield* Schema.decodeUnknownEffect(SwitchReceipt)({
        action: "promoted",
        deployment: promotionHistory[0]?.id,
        approval: expectedReceipt.approval,
        version: candidate.version,
      });
      expect(bind(candidate.bundle)).toBe(scope);
      expect(bind(retained.bundle)).toBe(scope);
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const {
              rules,
              configure,
              put,
              post,
              status,
              accepted,
              approve,
              target,
            } = yield* access(host, keys, undefined, undefined, scope);
            const now = yield* Clock.currentTimeMillis;
            const staffed = {
              ...rules,
              policy: {
                ...rules.policy,
                members: [
                  ...rules.policy.members,
                  { principal: backup, team: "ops" },
                ],
              },
              expiries: [
                ...rules.expiries,
                {
                  principal: backup,
                  expires: mode === "expired" ? now - 1 : now + 600000,
                },
              ],
            };
            yield* configure(staffed);
            yield* approve;
            yield* accepted(runner, "Start", "executing");
            expect(yield* status(runner, "Deliver")).toBe(200);
            const control = yield* host.control;
            const policy = yield* Effect.promise(() =>
              control.head(scope + "/rules"),
            );
            if (!policy) return yield* Effect.die("Missing control policy");
            const order = {
              target: { ...target, generation: target.generation + 1 },
              deployment: promotion.deployment,
              approval: promotion.approval,
              operator: human,
              policyVersion: policy.version,
              expires: now + 120000,
            };
            yield* put(scope + "/recovery-hold", order);
            const first = yield* post(human, order, scope, undefined, "/_hold");
            expect(first.status).toBe(200);
            const hold = yield* Schema.decodeUnknownEffect(Record)(
              yield* Effect.promise<unknown>(() => first.json()),
              { onExcessProperty: "error" },
            );
            expect(hold).toMatchObject({ order, actor: human });
            yield* host.restart;
            const decision = {
              action: "ApproveGatewayRollback",
              hold,
              approver: backup,
            };
            const stage = (body: unknown) =>
              put(scope + "/recovery-consent", body);
            const confirm = (who: string, body: unknown = decision) =>
              post(who, body, scope, undefined, "/_approve-recovery");
            expect((yield* confirm(backup)).status).toBe(403);
            for (const who of [human, reviewer, agent]) {
              const other = { ...decision, approver: who };
              yield* stage(other);
              expect((yield* confirm(who, other)).status).toBe(403);
            }
            const wrong = {
              ...decision,
              hold: {
                ...hold,
                order: { ...order, approval: "e".repeat(64) },
              },
            };
            yield* stage(wrong);
            expect((yield* confirm(backup, wrong)).status).toBe(403);
            yield* stage(decision);
            if (mode === "withdrawn")
              yield* configure({ ...staffed, revoked: [human] });
            expect(yield* status(agent, "Request")).toBe(409);
            expect(provider.requests).toEqual([]);
            if (mode !== "approved") {
              expect((yield* confirm(backup)).status).toBe(403);
              yield* host.restart;
              expect(yield* status(agent, "Request")).toBe(409);
              return;
            }
            const [one, two] = yield* Effect.all(
              [confirm(backup), confirm(backup)],
              { concurrency: 2 },
            );
            expect([one.status, two.status].sort((a, b) => a - b)).toEqual([
              200, 409,
            ]);
            const success = one.status === 200 ? one : two;
            expect(success.headers.get("Cache-Control")).toBe("no-store");
            const acceptedDecision = yield* Schema.decodeUnknownEffect(
              GatewayDecision,
            )(yield* Effect.promise<unknown>(() => success.json()), {
              onExcessProperty: "error",
            });
            expect(acceptedDecision).toMatchObject(decision);
            const pinned = acceptedDecision.hold.order;
            expect(pinned.approval).toBe(promotion.approval);
            expect(pinned.deployment).toBe(promotion.deployment);
            // The test operator owns the immutable directory and the provider lock.
            const receipt = yield* provider.run(
              "rollback-self",
              directory,
              pinned.deployment,
            );
            expect(
              yield* Schema.decodeEffect(Schema.fromJsonString(SwitchReceipt))(
                receipt,
              ),
            ).toEqual(
              yield* Schema.decodeUnknownEffect(SwitchReceipt)(expectedReceipt),
            );
            expect(provider.mutations).toEqual([expectedMutation]);
            expect(yield* status(agent, "Request")).toBe(409);
            yield* host.restart;
            expect((yield* confirm(backup)).status).toBe(409);
            expect(yield* status(runner, "Deliver")).toBe(409);
            expect(
              yield* provider.run(
                "reconcile-rollback-self",
                directory,
                pinned.deployment,
              ),
            ).toBe(receipt);
            expect(provider.mutations).toEqual([expectedMutation]);
          }),
        keys.jwks,
        undefined,
        "hold",
      );
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
