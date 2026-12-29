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
  type candidate,
  standardPair,
  type Checkpoint,
  deploymentsUrl,
  gatewayProvider,
  lostRollbackReply,
  operatorDirectory,
} from "../../tests/gateway-lockout-fixture.ts";
import { Scope } from "./environment.ts";
import {
  DispatchReceipt,
  GatewayDecision,
  HoldRecord,
} from "./hold-contract.ts";
import { ownerLockout } from "./hold-signin-fixture.ts";
import { identities } from "./identity-fixture.ts";
import { executablePair, gatewayKeys } from "./lockout-runtime-fixture.ts";
import type { Rules } from "./permissions.ts";
import { holdFault, holdFaults, withRuntime } from "./runtime.ts";
import {
  access,
  human,
  agent,
  observer,
  reviewer,
  runner,
} from "./signed-fixture.ts";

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
  "approved late",
  "withdrawn",
  "expired",
  "lost dispatch",
  "lost provider reply",
  ...holdFaults,
  "interrupted",
  "wrong mutation",
  "permit expired",
  "deployment drift",
  "clock moved backwards",
  "coordinator clock regressed",
  "order expired",
  "dispatch session expired",
  "approval session expired",
  "hold session expired",
  "approver grant expired",
  "operator grant expired",
  "policy replaced",
  "policy replaced to revoke approver",
] as const)(
  "independent gateway rollback requires a separate decision on a durable hold (%s)",
  (mode) =>
    Effect.gen(function* () {
      const fault = holdFault(mode);
      const interrupted = mode === "lost provider reply" || fault !== undefined;
      const keys = interrupted ? yield* gatewayKeys : yield* identities();
      const directory = yield* operatorDirectory;
      const pair = interrupted ? yield* executablePair : standardPair;
      const {
        candidate,
        retained,
        promotionHistory,
        expectedReceipt,
        expectedMutation,
      } = pair;
      const plan = pair.approve(directory);
      const shortSession =
        mode === "approval session expired"
          ? backup
          : mode === "hold session expired"
            ? human
            : undefined;
      const delayed =
        mode === "approved late" ||
        mode === "order expired" ||
        mode === "dispatch session expired" ||
        shortSession !== undefined ||
        mode === "approver grant expired" ||
        mode === "operator grant expired";
      const rewind = mode === "coordinator clock regressed";
      let checkpoint: Checkpoint | undefined;
      const history = [...promotionHistory];
      const replacement = SwitchReceipt.fields.deployment.make(
        "66666666-6666-4666-8666-666666666666",
      );
      const lost = interrupted ? yield* lostRollbackReply : undefined;
      const provider = gatewayProvider({
        ...(lost ? { afterCommit: lost.afterCommit } : {}),
        initialHistory: history,
        retainedBundle: retained.bundle,
        promotedBundle: candidate.bundle,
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
            let expiring = shortSession;
            let dispatchIat: number | undefined;
            const signed = {
              ...keys,
              token: (id: string) =>
                keys.token(id, {
                  ...(id === expiring
                    ? { exp: Math.floor(shortExpiry / 1000) }
                    : {}),
                  ...(dispatchIat && id === human ? { iat: dispatchIat } : {}),
                }),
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
            const live = { ...target, generation: target.generation + 1 };
            if (lost) {
              expect(yield* status(runner, "Deliver")).toBe(200);
              expect(yield* status(agent, "Request")).toBe(200);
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
            }
            const recovery = lost
              ? yield* ownerLockout(
                  provider,
                  directory,
                  plan,
                  promotion,
                  pair,
                  host,
                  target,
                  staffed,
                  fault,
                )
              : undefined;
            const control = yield* host.control;
            const policy = yield* Effect.promise(() =>
              control.head(scope + "/rules"),
            );
            if (!policy) return yield* Effect.die("Missing control policy");
            const order = {
              target: live,
              deployment: promotion.deployment,
              approval: promotion.approval,
              operator: human,
              policyVersion: policy.version,
              expires: mode === "order expired" ? shortExpiry : now + 300_000,
            };
            expect(yield* edit("recovery-hold", order)).toBe(true);
            const first = yield* post(human, order, scope, undefined, "/_hold");
            expect(first.status).toBe(200);
            if (fault && fault !== "readback-hold")
              expect(first.headers.get("X-Test-Checkpoint")).toBe("null");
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
            expiring = mode === "dispatch session expired" ? human : undefined;
            // Valid at verification (+90 s), before iat at both later samples.
            if (rewind) dispatchIat = Math.floor(shortExpiry / 1000);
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
              // Race identical requests, then lose the only usable response.
              const replies = yield* Effect.all([start(human), start(human)], {
                concurrency: 2,
              });
              expect(
                replies.map((reply) => reply.status).sort((a, b) => a - b),
              ).toEqual([200, 409]);
              yield* host.restart;
              expect((yield* start(human)).status).toBe(409);
              expect((yield* confirm(backup)).status).toBe(409);
              expect(yield* status(agent, "Request")).toBe(409);
              expect(provider.requests).toEqual([]);
            }
            // Fault injection bypasses the normal frozen control writer.
            if (mode === "policy replaced") yield* configure(staffed);
            if (mode === "policy replaced to revoke approver")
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
            const evaluated = yield* Deferred.make<{
              allowed: boolean;
              active: string | undefined;
              saved: typeof DispatchReceipt.Type;
              sendAt: number;
            }>();
            const switchFault =
              mode === "permit expired" ||
              mode === "deployment drift" ||
              mode === "clock moved backwards";
            const boundary =
              switchFault || mode === "approved late"
                ? yield* TestClock.make()
                : undefined;
            const clock = boundary ?? (yield* Clock.Clock);
            const runCheckpoint = Effect.runPromiseWith(
              yield* Effect.context<never>(),
            );
            const checkpoints: number[] = [];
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
                  if (
                    !matchesDecision(saved, acceptedDecision, staffed.expiries)
                  )
                    return () => false;
                  if (mode === "interrupted") {
                    yield* Deferred.succeed(waiting, signal);
                    yield* Deferred.await(release);
                  }
                  if (mode === "deployment drift") {
                    // A second deployment of the same bytes wins after the
                    // checkpoint. Only the provider's active ID has changed.
                    history.unshift({
                      id: replacement,
                      versions: [
                        { version_id: candidate.version, percentage: 100 },
                      ],
                    });
                  }
                  if (boundary) {
                    let sendAt = saved.recordedAt;
                    if (mode === "clock moved backwards") sendAt--;
                    if (mode === "permit expired") sendAt = saved.expires;
                    yield* boundary.setTime(sendAt);
                  }
                  return (active: string | undefined) => {
                    const sendAt = clock.currentTimeMillisUnsafe();
                    const allowed =
                      frozen &&
                      active === pinned.deployment &&
                      saved.recordedAt <= sendAt &&
                      sendAt < saved.expires;
                    Deferred.doneUnsafe(
                      evaluated,
                      Effect.succeed({ allowed, active, saved, sendAt }),
                    );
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
            if (lost && recovery) {
              yield* lost.interrupt(rollback);
              const { allowed, saved } = yield* Deferred.await(evaluated);
              expect(allowed).toBe(true);
              expect(provider.mutations).toEqual([expectedMutation]);
              expect(provider.activeVersion()).toBe(retained.version);
              const restartAndCheckHold = yield* recovery(saved);
              expect(yield* status(runner, "Deliver")).toBe(409);
              yield* restartAndCheckHold();
              expect((yield* start(human)).status).toBe(409);
              expect((yield* confirm(backup)).status).toBe(409);
              const beforeRetry = provider.requests.length;
              const retry = yield* Effect.flip(rollback);
              expect(retry.phase).toBe("update");
              expect(
                provider.requests.filter(({ method }) => method !== "GET"),
              ).toEqual([{ url: deploymentsUrl, method: "POST" }]);
              expect(provider.requests.slice(beforeRetry)).toContainEqual({
                method: "GET",
                url: deploymentsUrl,
              });
              expect(yield* status(agent, "Request")).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(409);
              yield* restartAndCheckHold();
              expect(yield* status(agent, "Request")).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(409);
              expect((yield* confirm(backup)).status).toBe(409);
              expect((yield* start(human)).status).toBe(409);
              expect(checkpoints).toEqual([200]);
              expect(provider.mutations).toEqual([expectedMutation]);
              expect(provider.unexpected).toEqual([]);
              return;
            }
            if (mode !== "approved" && mode !== "approved late") {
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
                expect((yield* Deferred.await(evaluated)).allowed).toBe(true);
              } else yield* unconfirmed(rollback);
              if (switchFault) {
                expect(yield* Deferred.isDone(evaluated)).toBe(true);
                const { allowed, active, saved, sendAt } =
                  yield* Deferred.await(evaluated);
                expect(allowed).toBe(false);
                expect(active).toBe(
                  mode === "deployment drift" ? replacement : pinned.deployment,
                );
                if (mode === "permit expired") {
                  expect(Number(saved.expires)).toBe(shortExpiry);
                  expect(sendAt).toBe(saved.expires);
                } else {
                  expect(sendAt).toBe(
                    mode === "deployment drift"
                      ? saved.recordedAt
                      : saved.recordedAt - 1,
                  );
                  expect(sendAt).toBeLessThan(saved.expires);
                }
              }
              if (mode === "interrupted" || switchFault) {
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
            if (mode === "approved late") {
              expect(yield* Deferred.isDone(evaluated)).toBe(true);
              const { allowed, saved } = yield* Deferred.await(evaluated);
              expect(saved.recordedAt).toBeGreaterThanOrEqual(now + 90_000);
              expect(allowed).toBe(true);
            }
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
        fault ?? (rewind ? "rewind-hold" : delayed ? "late-hold" : "hold"),
        keys.issuer,
      );
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
