import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";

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
import {
  DispatchReceipt,
  GatewayDecision,
  HoldRecord,
} from "./hold-contract.ts";
import { identities } from "./identity-fixture.ts";
import { withRuntime } from "./runtime.ts";
import { access, human, agent, reviewer, runner } from "./signed-fixture.ts";

const alternate = "user:alternate";
const backup = "user:backup";
const scope = Scope.make("studio/welcome/production");
const bind = (bundle: typeof candidate.bundle) =>
  bundle.bindings.find((item) => item.name === "ENVIRONMENT_SCOPE")?.text;

test.each(["approved", "withdrawn", "expired", "lost dispatch"])(
  "independent gateway rollback requires a separate decision on a durable hold (%s)",
  (mode) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      const directory = yield* operatorDirectory;
      publishPlan(directory);
      let checkpoint: ((body: unknown) => Promise<() => boolean>) | undefined;
      const provider = gatewayProvider({
        beforeCommit: (body) =>
          checkpoint ? checkpoint(body) : Promise.resolve(() => false),
      });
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
                  { principal: alternate, team: "ops" },
                  { principal: backup, team: "ops" },
                ],
              },
              expiries: [
                ...rules.expiries,
                { principal: alternate, expires: now + 600000 },
                {
                  principal: backup,
                  expires: mode === "expired" ? now - 1 : now + 600000,
                },
              ],
            };
            // Single trusted control writer. Freeze all three records before
            // dispatch, retaining the fence even on a lost response.
            let frozen = false;
            const edit = (key: string, value: unknown) =>
              Effect.suspend(() =>
                frozen
                  ? Effect.succeed(false)
                  : put(scope + "/" + key, value).pipe(Effect.as(true)),
              );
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
            expect(yield* edit("recovery-hold", order)).toBe(true);
            const first = yield* post(human, order, scope, undefined, "/_hold");
            expect(first.status).toBe(200);
            const hold = yield* Schema.decodeUnknownEffect(HoldRecord)(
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
            const stage = (body: unknown) => edit("recovery-consent", body);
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
            expect((yield* confirm(alternate)).status).toBe(403);
            expect((yield* confirm(backup, wrong)).status).toBe(403);
            const revoke = edit("rules", { ...staffed, revoked: [human] });
            if (mode === "withdrawn") expect(yield* revoke).toBe(true);
            frozen = true;
            expect(yield* status(agent, "Request")).toBe(409);
            expect(provider.requests).toEqual([]);
            if (mode === "withdrawn" || mode === "expired") {
              expect((yield* confirm(backup)).status).toBe(403);
              yield* host.restart;
              expect(yield* status(agent, "Request")).toBe(409);
              return;
            }
            const [one, two, withdrew, replaced, cancelled] = yield* Effect.all(
              [
                confirm(backup),
                confirm(backup),
                revoke,
                edit("recovery-hold", wrong.hold.order),
                stage(null),
              ],
              { concurrency: 5 },
            );
            expect([withdrew, replaced, cancelled]).toEqual([
              false,
              false,
              false,
            ]);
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
            const dispatch = {
              action: "DispatchGatewayRollback",
              decision: acceptedDecision,
            };
            const start = (who: string, body: unknown = dispatch) =>
              post(who, body, scope, undefined, "/_dispatch-recovery");
            expect((yield* start(backup)).status).toBe(403);
            expect((yield* start(alternate)).status).toBe(403);
            expect(
              (yield* start(human, {
                ...dispatch,
                decision: { ...acceptedDecision, approver: alternate },
              })).status,
            ).toBe(403);
            if (mode === "lost dispatch") {
              // Consume the checkpoint, then discard the response before the
              // operator can use it. Nothing can grant a second attempt.
              expect((yield* start(human)).status).toBe(200);
              yield* host.restart;
              expect((yield* start(human)).status).toBe(409);
              expect((yield* confirm(backup)).status).toBe(409);
              expect(yield* status(agent, "Request")).toBe(409);
              expect(provider.requests).toEqual([]);
              return;
            }
            const clock = yield* Clock.Clock;
            const runCheckpoint = Effect.runPromiseWith(
              yield* Effect.context<never>(),
            );
            const checkpoints: number[] = [];
            checkpoint = (body) =>
              runCheckpoint(
                Effect.gen(function* () {
                  if (!isDeepStrictEqual(body, expectedMutation))
                    return () => false;
                  const response = yield* start(human);
                  checkpoints.push(response.status);
                  if (response.status !== 200) return () => false;
                  const saved = yield* Schema.decodeUnknownEffect(
                    DispatchReceipt,
                  )(yield* Effect.promise<unknown>(() => response.json()), {
                    onExcessProperty: "error",
                  });
                  if (
                    !Schema.toEquivalence(GatewayDecision)(
                      saved.decision,
                      acceptedDecision,
                    ) ||
                    saved.authority.policyVersion !== pinned.policyVersion ||
                    saved.authority.delegation ||
                    saved.recordedAt < acceptedDecision.recordedAt ||
                    saved.expires >
                      Math.min(
                        pinned.expires,
                        hold.authority.expires,
                        acceptedDecision.authority.expires,
                        saved.authority.expires,
                      )
                  )
                    return () => false;
                  return () => {
                    const sendAt = clock.currentTimeMillisUnsafe();
                    return (
                      frozen &&
                      saved.recordedAt <= sendAt &&
                      sendAt < saved.expires
                    );
                  };
                }),
              );
            // The test operator owns the immutable directory and the provider lock.
            const receipt = yield* provider.run(
              "rollback-self",
              directory,
              pinned.deployment,
              pinned.approval,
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
                pinned.approval,
              ),
            ).toBe(receipt);
            expect(provider.mutations).toEqual([expectedMutation]);
            expect(provider.unexpected).toEqual([]);
            expect(checkpoints).toEqual([200]);
            expect((yield* start(human)).status).toBe(409);
            expect(yield* status(agent, "Request")).toBe(409);
            expect(yield* revoke).toBe(false);
          }),
        keys.jwks,
        undefined,
        "hold",
      );
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
