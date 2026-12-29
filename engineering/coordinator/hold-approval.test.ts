import { expect, test } from "bun:test";
import { isDeepStrictEqual } from "node:util";

import {
  Cause,
  Clock,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { SwitchReceipt } from "../../src/hosts/gateway-update-history.ts";
import {
  approve as publishPlan,
  candidate,
  type Checkpoint,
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
import type { Rules } from "./permissions.ts";
import { withRuntime } from "./runtime.ts";
import { access, human, agent, reviewer, runner } from "./signed-fixture.ts";

const alternate = "user:alternate";
const backup = "user:backup";
const scope = Scope.make("studio/welcome/production");
const bind = (bundle: typeof candidate.bundle) =>
  bundle.bindings.find((item) => item.name === "ENVIRONMENT_SCOPE")?.text;

function matchesDecision(
  saved: typeof DispatchReceipt.Type,
  decision: typeof GatewayDecision.Type,
  expiries: typeof Rules.Encoded.expiries,
) {
  const { hold, approver } = decision;
  const grantExpiry = (id: typeof approver) =>
    expiries.find((row) => row.principal === id)?.expires ?? 0;
  return (
    Schema.toEquivalence(GatewayDecision)(saved.decision, decision) &&
    saved.authority.policyVersion === hold.order.policyVersion &&
    !saved.authority.delegation &&
    saved.recordedAt >= decision.recordedAt &&
    saved.expires <=
      Math.min(
        hold.order.expires,
        hold.authority.expires,
        decision.authority.expires,
        saved.authority.expires,
        grantExpiry(hold.order.operator),
        grantExpiry(approver),
      )
  );
}

// Advance only the CLI's read-only reconciliation polls. The operator and
// Workerd clocks are separate from the CLI's retry schedule.
const unconfirmed = Effect.fnUntraced(function* (
  rollback: ReturnType<ReturnType<typeof gatewayProvider>["run"]>,
) {
  const polling = yield* TestClock.make();
  const refusal = yield* Effect.flip(rollback).pipe(
    Effect.provideService(Clock.Clock, {
      ...polling,
      sleep: (duration) =>
        Duration.toMillis(duration) === 2000
          ? polling.adjust(duration)
          : polling.sleep(duration),
    }),
  );
  expect(refusal.phase).toBe("unconfirmed");
});

test.each([
  "approved",
  "withdrawn",
  "expired",
  "lost dispatch",
  "interrupted",
  "wrong mutation",
  "permit expired",
  "approval session expired",
  "hold session expired",
  "approver grant expired",
  "operator grant expired",
  "policy replaced",
  "approver revoked",
])(
  "independent gateway rollback requires a separate decision on a durable hold (%s)",
  (mode) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      const directory = yield* operatorDirectory;
      publishPlan(directory);
      const shortSession =
        mode === "approval session expired"
          ? backup
          : mode === "hold session expired"
            ? human
            : undefined;
      const delayed =
        shortSession !== undefined ||
        mode === "approver grant expired" ||
        mode === "operator grant expired";
      let checkpoint: Checkpoint | undefined;
      const provider = gatewayProvider({
        beforeCommit: (body, signal) =>
          checkpoint ? checkpoint(body, signal) : Promise.resolve(() => false),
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
            const now = yield* Clock.currentTimeMillis;
            const shortExpiry = now + 60_000;
            let issued = false;
            const signed = {
              ...keys,
              token: (id: string) =>
                keys.token(
                  id,
                  !issued && id === shortSession
                    ? { exp: Math.floor(shortExpiry / 1000) }
                    : {},
                ),
            };
            const {
              rules,
              configure,
              put,
              post,
              status,
              accepted,
              approve,
              target,
            } = yield* access(host, signed, undefined, undefined, scope);
            const backupExpires =
              mode === "expired"
                ? now - 1
                : mode === "approver grant expired" || mode === "permit expired"
                  ? shortExpiry
                  : now + 600000;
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
                ...rules.expiries.map((row) =>
                  mode === "operator grant expired" && row.principal === human
                    ? { ...row, expires: shortExpiry }
                    : row,
                ),
                { principal: alternate, expires: now + 600000 },
                { principal: backup, expires: backupExpires },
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
            // Dispatch always uses a fresh operator token, even in the late profile.
            issued = true;
            if (shortSession) {
              const session = shortSession === human ? hold : acceptedDecision;
              expect(Number(session.authority.expires)).toBe(
                Math.floor(shortExpiry / 1000) * 1000,
              );
            }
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
            }
            // Fault injection bypasses the normal frozen control writer.
            if (mode === "policy replaced") yield* configure(staffed);
            if (mode === "approver revoked")
              yield* configure({ ...staffed, revoked: [backup] });
            const expected =
              mode === "wrong mutation"
                ? {
                    ...expectedMutation,
                    annotations: { "workers/message": "wrong plan" },
                  }
                : expectedMutation;
            const waiting = yield* Deferred.make<AbortSignal>();
            const release = yield* Deferred.make<void>();
            const evaluated = yield* Deferred.make<boolean>();
            const boundary =
              mode === "permit expired" ? yield* TestClock.make() : undefined;
            const clock = boundary ?? (yield* Clock.Clock);
            const runCheckpoint = Effect.runPromiseWith(
              yield* Effect.context<never>(),
            );
            const checkpoints: number[] = [];
            const deadlines: number[] = [];
            checkpoint = (body, signal) =>
              runCheckpoint(
                Effect.gen(function* () {
                  if (!isDeepStrictEqual(body, expected)) return () => false;
                  const response = yield* start(human);
                  checkpoints.push(response.status);
                  if (response.status !== 200) return () => false;
                  const saved = yield* Schema.decodeUnknownEffect(
                    DispatchReceipt,
                  )(yield* Effect.promise<unknown>(() => response.json()), {
                    onExcessProperty: "error",
                  });
                  deadlines.push(saved.expires);
                  if (
                    !matchesDecision(saved, acceptedDecision, staffed.expiries)
                  )
                    return () => false;
                  if (mode === "interrupted") {
                    yield* Deferred.succeed(waiting, signal);
                    yield* Deferred.await(release);
                  }
                  if (boundary) yield* boundary.setTime(saved.expires);
                  return (active: string | undefined) => {
                    const sendAt = clock.currentTimeMillisUnsafe();
                    const allowed =
                      frozen &&
                      active === pinned.deployment &&
                      saved.recordedAt <= sendAt &&
                      sendAt < saved.expires;
                    Deferred.doneUnsafe(evaluated, Effect.succeed(allowed));
                    return allowed;
                  };
                }),
              );
            // The test operator owns the immutable directory and the provider lock.
            const rollback = provider.run(
              "rollback-self",
              directory,
              pinned.deployment,
              pinned.approval,
            );
            if (mode !== "approved") {
              if (mode === "interrupted") {
                const attempt = yield* Effect.forkChild(rollback);
                const signal = yield* Deferred.await(waiting);
                yield* Fiber.interrupt(attempt);
                const exit = yield* Fiber.await(attempt);
                expect(
                  Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause),
                ).toBe(true);
                expect(signal.aborted).toBe(true);
                yield* Deferred.succeed(release, undefined);
                // The checkpoint returns a valid permit after client cancellation.
                expect(yield* Deferred.await(evaluated)).toBe(true);
              } else yield* unconfirmed(rollback);
              if (mode === "permit expired") {
                expect(deadlines).toEqual([shortExpiry]);
                expect(yield* Deferred.await(evaluated)).toBe(false);
              }
              if (mode === "interrupted" || mode === "permit expired") {
                expect(checkpoints).toEqual([200]);
                yield* host.restart;
                expect((yield* start(human)).status).toBe(409);
              } else if (mode === "wrong mutation")
                expect(checkpoints).toEqual([]);
              else
                expect(checkpoints).toEqual([
                  mode === "lost dispatch" ? 409 : 403,
                ]);
              expect(
                provider.requests.filter((r) => r.method === "POST"),
              ).toHaveLength(1);
              expect(provider.mutations).toEqual([]);
              expect(provider.activeVersion()).toBe(candidate.version);
              expect(provider.unexpected).toEqual([]);
              expect(yield* status(agent, "Request")).toBe(409);
              return;
            }
            const receipt = yield* rollback;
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
        delayed ? "late-hold" : "hold",
      );
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
