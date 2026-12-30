import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { isDeepStrictEqual } from "node:util";

import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Duration,
  Effect,
  Exit,
  Fiber,
  Option,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import { SwitchReceipt } from "../../src/hosts/gateway-update-history.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Update } from "../../src/hosts/platform-receipts.ts";
import { Generation } from "../../src/release/index.ts";
import {
  type candidate,
  standardPair,
  type Checkpoint,
  deploymentsUrl,
  gatewayProvider,
  lostRollbackReply,
  operatorDirectory,
} from "../../tests/gateway-lockout-fixture.ts";
import { lockoutTarget } from "../../tests/lockout-probe-fixture.ts";
import {
  OwnerTarget,
  targetFingerprint,
} from "../../tools/owner-probe-contract.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import {
  DispatchReceipt,
  GatewayDecision,
  HoldRecord,
} from "./hold-contract.ts";
import { GatewayEvidence } from "./hold-gateway.ts";
import { RetainedIncident } from "./hold-reconcile.ts";
import { ownerLockout } from "./hold-signin-fixture.ts";
import { identities } from "./identity-fixture.ts";
import { executablePair, gatewayKeys } from "./lockout-runtime-fixture.ts";
import type { Rules } from "./permissions.ts";
import {
  admissionFaults,
  holdFault,
  holdFaults,
  withRuntime,
} from "./runtime.ts";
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

// The dispatch-only profiles use a synthetic denial. The interrupted
// switch exercises the actual gateway and the independent owner probe.
const denial = Effect.fnUntraced(function* (
  { plan, promotion, observedAt }: typeof GatewayEvidence.Type,
  issuer: string,
  ownerAfter: number = observedAt - 1,
) {
  const update = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    plan,
  );
  const target = yield* Schema.decodeEffect(OwnerTarget)({
    ...lockoutTarget,
    issuer,
  });
  const pass = (status: number | null) => ({
    status,
    verdict: "pass" as const,
    reason: null,
  });
  const retained = yield* Schema.decodeEffect(RetainedIncident)({
    target,
    promotion,
    plan,
    failure: {
      advisory: true,
      observedAt: DateTime.make(observedAt).pipe(
        Option.getOrThrow,
        DateTime.formatIso,
      ),
      ownerAfter,
      targetFingerprint: targetFingerprint({
        ...target,
        version: promotion.version,
        digest: update.manifest.moduleDigest,
      }),
      outcome: "failed",
      checks: {
        publicHttp: pass(200),
        protectedRoute: pass(302),
        servedVersion: pass(200),
        moduleDigest: pass(null),
        ownerSignIn: {
          status: 403,
          verdict: "fail",
          reason: "gateway-denied",
          method: "manual-browser",
        },
      },
    },
  });
  return yield* Schema.encodeEffect(Schema.fromJsonString(RetainedIncident))(
    retained,
  );
});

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
  "prior observation",
  "prior reconciliation",
  "withdrawn",
  "expired",
  "lost dispatch",
  "unwitnessed gateway",
  "stale gateway",
  "unwitnessed incident",
  "missing incident",
  "missing gateway",
  "incident proof replaced",
  "gateway proof replaced",
  "lost provider reply",
  ...holdFaults,
  ...admissionFaults,
  "interrupted",
  "wrong mutation",
  "permit expired",
  "deployment drift",
  "version drift",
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
      const interrupted =
        mode === "early cancellation" ||
        mode === "orphan successor" ||
        mode === "lost provider reply" ||
        holdFaults.some((profile) => profile === mode);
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
            const previous =
              mode === "prior observation" || mode === "prior reconciliation";
            if (previous) {
              const first = yield* access(
                host,
                signed,
                Generation.make(0),
                Target.fields.operation.make("initial"),
                scope,
              );
              yield* first.approve;
              yield* first.accepted(runner, "Start", "executing");
              expect(yield* first.status(runner, "Deliver")).toBe(200);
              const applied = Target.make({
                ...first.target,
                generation: Target.fields.generation.make(1),
              });
              const reconcile = first.recovery(human, "Reconcile", applied);
              if (mode === "prior reconciliation")
                expect((yield* reconcile).status).toBe(200);
              yield* first.put(scope + "/observation", {
                target: applied,
                observer,
                observedAt: yield* Clock.currentTimeMillis,
                healthy: true,
              });
              if (mode === "prior observation") {
                yield* Effect.sleep("10 millis");
                expect((yield* reconcile).status).toBe(200);
              }
              // Reconcile after sampling is valid with the original appliedAt.
              expect(
                (yield* first.post(observer, {
                  action: "Observe",
                  target: applied,
                })).status,
              ).toBe(200);
              yield* host.restart;
            }
            const {
              rules,
              configure,
              put,
              post,
              status,
              accepted,
              approve,
              target,
            } = yield* access(
              host,
              signed,
              Generation.make(previous ? 1 : 0),
              undefined,
              scope,
            );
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
            // Single trusted control writer. Freeze the records before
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
            if (
              lost ||
              mode === "inconsistent live" ||
              mode === "untimed observation" ||
              mode === "contradictory time" ||
              mode === "inconsistent failed" ||
              mode === "inconsistent evidence"
            ) {
              expect(yield* status(runner, "Deliver")).toBe(200);
              expect(yield* status(agent, "Request")).toBe(200);
              yield* put(scope + "/observation", {
                target: live,
                observer,
                observedAt: yield* Clock.currentTimeMillis,
                healthy: mode !== "inconsistent failed",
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
            // Leave room for the synthetic owner check one millisecond before the observation.
            if (!recovery) yield* Effect.sleep("10 millis");
            const deployments = provider.activeHistory();
            const evidence = yield* Schema.decodeUnknownEffect(GatewayEvidence)(
              {
                installation: pair.installationReceipt,
                plan: readFileSync(plan, "utf8"),
                promotion,
                deployments,
                observedAt:
                  (yield* Clock.currentTimeMillis) -
                  (mode === "stale gateway" ? 30_001 : 0),
              },
              { onExcessProperty: "error" },
            );
            const bytes = yield* Schema.encodeEffect(
              Schema.fromJsonString(GatewayEvidence),
            )(evidence);
            const publish = Effect.fnUntraced(function* (
              name: "gateway" | "incident",
              text: string,
            ) {
              if (mode !== "missing " + name) {
                const saved = yield* Effect.promise(() =>
                  control.put(scope + "/recovery-" + name, text, {
                    onlyIf: { etagDoesNotMatch: "*" },
                  }),
                );
                expect(saved).not.toBeNull();
              }
              return hash(text);
            });
            const gatewayEvidence = yield* publish("gateway", bytes);
            const incidentEvidence =
              recovery?.incidentEvidence ??
              (yield* publish(
                "incident",
                yield* denial(
                  mode === "stale gateway"
                    ? {
                        ...evidence,
                        observedAt: GatewayEvidence.fields.observedAt.make(
                          yield* Clock.currentTimeMillis,
                        ),
                      }
                    : evidence,
                  keys.issuer,
                  mode === "early incident" ? now - 1 : undefined,
                ),
              ));
            const order = {
              target: live,
              deployment: promotion.deployment,
              approval: promotion.approval,
              ...(mode === "unwitnessed gateway" ? {} : { gatewayEvidence }),
              ...(mode === "unwitnessed incident" ? {} : { incidentEvidence }),
              operator: human,
              policyVersion: policy.version,
              expires: mode === "order expired" ? shortExpiry : now + 300_000,
            };
            expect(yield* edit("recovery-hold", order)).toBe(true);
            const first = yield* post(human, order, scope, undefined, "/_hold");
            expect(first.status).toBe(200);
            if (
              holdFaults.some((profile) => profile === mode) &&
              fault !== "readback-hold"
            )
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
            const otherIncident = {
              ...decision,
              hold: {
                ...hold,
                order: { ...order, incidentEvidence: "e".repeat(64) },
              },
            };
            yield* stage(otherIncident);
            expect((yield* confirm(backup, otherIncident)).status).toBe(403);
            yield* stage(decision);
            expect((yield* confirm(alternate)).status).toBe(403);
            expect((yield* confirm(backup, wrong)).status).toBe(403);
            if (
              mode === "prior observation" ||
              mode === "early incident" ||
              mode === "untimed observation" ||
              mode === "contradictory time" ||
              mode === "early cancellation" ||
              mode === "orphan successor" ||
              mode === "orphan reconciliation" ||
              mode === "orphan rollback" ||
              mode === "orphan refresh" ||
              mode === "still future" ||
              mode === "orphan before approval" ||
              mode === "noninitial writer" ||
              mode === "orphan import" ||
              mode === "unwitnessed gateway" ||
              mode === "stale gateway" ||
              mode === "unwitnessed incident" ||
              mode === "missing incident" ||
              mode === "missing gateway"
            ) {
              const code =
                mode === "missing incident" || mode === "missing gateway"
                  ? 403
                  : 409;
              const refused = Effect.fnUntraced(function* () {
                const reply = yield* confirm(backup);
                expect(reply.status).toBe(code);
                if (fault) {
                  expect(reply.headers.get("X-Test-Approval")).toBe("empty");
                  expect(reply.headers.get("X-Test-Dispatch")).toBe("empty");
                }
              });
              yield* refused();
              yield* host.restart;
              yield* refused();
              expect(yield* status(agent, "Request")).toBe(409);
              expect(provider.requests).toEqual([]);
              return;
            }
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
            if (
              mode === "later application" ||
              mode === "later null" ||
              mode === "inconsistent live" ||
              mode === "inconsistent evidence" ||
              mode === "inconsistent executing" ||
              mode === "inconsistent failed" ||
              mode === "missing journal" ||
              mode === "stray reconciliation"
            ) {
              const refused = Effect.fnUntraced(function* () {
                const reply = yield* start(human);
                expect(reply.status).toBe(409);
                expect(reply.headers.get("X-Test-Dispatch")).toBe("empty");
              });
              yield* refused();
              yield* host.restart;
              yield* refused();
              expect(yield* status(agent, "Request")).toBe(409);
              expect(provider.requests).toEqual([]);
              return;
            }
            if (
              mode === "gateway proof replaced" ||
              mode === "incident proof replaced"
            ) {
              // Bypass the operator fence, keeping the replacement canonical.
              const reopened = yield* host.control;
              const changed = GatewayEvidence.make({
                ...evidence,
                observedAt: GatewayEvidence.fields.observedAt.make(
                  evidence.observedAt - 1,
                ),
              });
              if (mode === "gateway proof replaced") {
                const other = yield* Schema.encodeEffect(
                  Schema.fromJsonString(GatewayEvidence),
                )(changed);
                yield* Effect.promise(() =>
                  reopened.put(scope + "/recovery-gateway", other),
                );
              } else {
                const other = yield* denial(changed, keys.issuer);
                yield* Effect.promise(() =>
                  reopened.put(scope + "/recovery-incident", other),
                );
              }
              expect((yield* start(human)).status).toBe(409);
              yield* host.restart;
              expect((yield* start(human)).status).toBe(409);
              expect(yield* status(agent, "Request")).toBe(409);
              expect(provider.requests).toEqual([]);
              return;
            }
            expect(
              (yield* start(human, { ...dispatch, generation: 2 })).status,
            ).toBe(403);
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
              mode === "version drift" ||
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
                    !matchesDecision(
                      saved,
                      acceptedDecision,
                      staffed.expiries,
                    ) ||
                    saved.gateway.retained.generation !== 0 ||
                    saved.gateway.retained.deployment !==
                      pair.installationReceipt.deployment.id ||
                    saved.gateway.base.generation !== 1 ||
                    saved.gateway.base.deployment !== promotion.deployment ||
                    saved.gateway.base.version !== candidate.version ||
                    saved.gateway.generation !== 2 ||
                    saved.gateway.retained.version !== retained.version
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
                  if (mode === "version drift") {
                    // Same ID but a contradictory provider version.
                    const active = history[0];
                    if (!active) return yield* Effect.die("Missing promotion");
                    history[0] = {
                      ...active,
                      versions: [
                        { version_id: retained.version, percentage: 100 },
                      ],
                    };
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
                      isDeepStrictEqual(
                        provider.activeHistory(),
                        deployments,
                      ) &&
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
              const restartAndCheckHold = yield* recovery.recover(saved);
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
              yield* restartAndCheckHold("suspend");
              expect(yield* status(agent, "Request")).toBe(409);
              expect(yield* status(runner, "Deliver")).toBe(409);
              expect((yield* confirm(backup)).status).toBe(409);
              expect((yield* start(human)).status).toBe(409);
              expect(checkpoints).toEqual([200]);
              expect(provider.mutations).toEqual([expectedMutation]);
              expect(provider.unexpected).toEqual([]);
              return;
            }
            if (
              mode !== "approved" &&
              mode !== "approved late" &&
              mode !== "prior reconciliation"
            ) {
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
                    mode === "clock moved backwards"
                      ? saved.recordedAt - 1
                      : saved.recordedAt,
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
              expect(provider.activeVersion()).toBe(
                mode === "version drift" ? retained.version : candidate.version,
              );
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
