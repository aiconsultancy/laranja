import { expect } from "bun:test";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

import { Cause, Clock, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  EnvironmentInput,
  EnvironmentView,
} from "../../src/hosts/environment-contract.ts";
import { SwitchReceipt } from "../../src/hosts/gateway-update-history.ts";
import { Version } from "../../src/hosts/gateway-version.ts";
import { Generation } from "../../src/release/index.ts";
import {
  type gatewayPair,
  deploymentsUrl,
  type gatewayProvider,
} from "../../tests/gateway-lockout-fixture.ts";
import {
  lockoutTarget,
  observeOwner,
  runLockoutProbe,
} from "../../tests/lockout-probe-fixture.ts";
import { projectLockoutIncident } from "../../tools/lockout-incident.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import { beginComparison } from "./hold-client-fixture.ts";
import type { DispatchReceipt } from "./hold-contract.ts";
import { retainIncident } from "./hold-reconcile-fixture.ts";
import {
  activeGateway,
  gatewayKeys,
  gatewayProject,
} from "./lockout-runtime-fixture.ts";
import type { Rules } from "./permissions.ts";
import type { CoordinatorRuntime, HoldFault } from "./runtime.ts";
import { access, human } from "./signed-fixture.ts";

const version = Schema.decodeUnknownEffect(Version);
const decodeReceipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SwitchReceipt),
  {
    onExcessProperty: "error",
  },
);

const view = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  return yield* Schema.decodeUnknownEffect(EnvironmentView)(
    yield* Effect.promise<unknown>(() => response.json()),
  );
});

// Exercise the ordinary Admin path before holding this same release.
// Leave a second offered cancellation outstanding across the rollback.
const pendingCancellation = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  gateway: Effect.Success<ReturnType<typeof activeGateway>>,
  target: typeof Target.Type,
  rules: typeof Rules.Encoded,
) {
  const keys = yield* gatewayKeys;
  const { scope } = target;
  const generation = Generation.make(target.generation + 1);
  const reserve = Effect.fnUntraced(function* (operation: string) {
    const next = yield* access(
      host,
      keys,
      generation,
      Target.fields.operation.make(operation),
      scope,
    );
    yield* next.accepted(human, "Request", "reserved");
    yield* next.configure({
      ...rules,
      policy: { ...rules.policy, changeScope: gatewayProject },
    });
    const reserved = yield* view(yield* gateway.environment());
    expect(reserved).toMatchObject({
      scope,
      generation,
      phase: "reserved",
      current: target.plan.release,
    });
    const cancel = reserved.actions.find((input) => input.action === "Cancel");
    if (!cancel) return yield* Effect.die("Missing cancellation");
    expect(cancel).toMatchObject({
      operation,
      generation,
      planId: next.target.plan.id,
    });
    return cancel;
  });
  const positive = yield* reserve("control");
  const cancelled = yield* view(yield* gateway.environment(positive));
  expect(cancelled.phase).toBe("idle");
  expect(cancelled.history[0]).toMatchObject({
    operation: "control",
    result: "cancelled",
    actor: human,
    generation,
  });
  return yield* reserve("successor");
});

// Collect the original denial before the operator freezes the writer.
// The synthetic gateway checks signed Access assertions independently
// of the Workerd coordinator and the operator's provider credentials.
export const ownerLockout = Effect.fnUntraced(function* (
  provider: ReturnType<typeof gatewayProvider>,
  directory: string,
  plan: string,
  promotion: typeof SwitchReceipt.Type,
  pair: ReturnType<typeof gatewayPair>,
  host: CoordinatorRuntime,
  target: typeof Target.Type,
  rules: typeof Rules.Encoded,
  fault: HoldFault | undefined,
) {
  const { candidate, retained, promotionHistory, expectedReceipt } = pair;
  const broken = yield* activeGateway(provider, candidate, host);
  const pending = yield* pendingCancellation(host, broken, target, rules);
  const { state } = yield* Schema.decodeUnknownEffect(
    Schema.Struct({ state: Environment.definition.state }),
  )(broken.trace().at(-1), { onExcessProperty: "error" });
  expect(state).toMatchObject({
    _tag: "reserved",
    operation: pending.operation,
    generation: pending.generation,
    requester: human,
    plan: { id: pending.planId },
    scope: target.scope,
    live: target.plan.release,
  });
  const promoted = yield* version(provider.activeVersion());
  expect(promoted).toBe(promotion.version);
  const promotedAt = yield* Clock.currentTimeMillis;
  const denied = yield* TestClock.make();
  yield* denied.setTime(promotedAt + 1);
  const failure = yield* runLockoutProbe(directory, {
    ownerAfter: promotedAt,
    expected: candidate,
    bundle: broken.bundle,
    fetch: broken.fetch,
    observation: yield* broken.observe.pipe(
      Effect.provideService(Clock.Clock, denied),
    ),
  }).pipe(Effect.provideService(Clock.Clock, denied));
  expect(failure).toMatchObject({
    outcome: "failed",
    checks: {
      publicHttp: { verdict: "pass" },
      protectedRoute: { verdict: "pass" },
      ownerSignIn: { verdict: "fail", reason: "gateway-denied" },
    },
  });
  const incident = {
    target: lockoutTarget,
    approval: promotion.approval,
    deployment: promotion.deployment,
    promotion,
    planBytes: readFileSync(plan),
    failure,
  };
  expect(yield* projectLockoutIncident(incident)).toMatchObject({
    incident: "confirmed",
    nextAction: "verify-recovery",
  });

  const { incidentEvidence, reconcileWriter } = yield* retainIncident(
    host,
    target.scope,
    { ...rules, policy: { ...rules.policy, changeScope: gatewayProject } },
    state,
    {
      target: incident.target,
      promotion,
      failure,
      plan: incident.planBytes.toString("utf8"),
    },
  );
  const recover = Effect.fnUntraced(function* (
    saved: typeof DispatchReceipt.Type,
  ) {
    const { approval, deployment } = saved.decision.hold.order;
    expect({ approval, deployment }).toEqual({
      approval: promotion.approval,
      deployment: promotion.deployment,
    });
    const servedVersion = yield* version(provider.activeVersion());
    const inactive = yield* Effect.exit(broken.observe);
    if (!Exit.isFailure(inactive))
      return yield* Effect.die("old runtime still active");
    expect(Cause.squash(inactive.cause)).toBe("active deployment changed");
    const restored = yield* activeGateway(provider, retained, host);
    const held = Effect.fnUntraced(function* (gateway: typeof restored) {
      expect((yield* gateway.environment(pending)).status).toBe(409);
      const calls = gateway.trace();
      expect(calls).toHaveLength(2);
      expect(calls[0]).toEqual({
        scope: target.scope,
        path: "/_environment",
        method: "POST",
      });
      expect(calls[1]).toStrictEqual({
        assertionPresent: true,
        status: 409,
        command: yield* Schema.encodeEffect(
          Schema.fromJsonString(EnvironmentInput),
        )(pending),
        hold: saved.decision.hold,
        state,
      });
    });
    yield* held(restored);
    expect(
      (yield* restored.environment(pending, "wrong audience")).status,
    ).toBe(403);
    expect(restored.trace()).toEqual([]);
    const stale = yield* restored.observe;
    expect(stale).toMatchObject({
      kind: "identity",
      principal: lockoutTarget.owner,
      read: true,
      servedVersion,
    });
    const localRecords = () =>
      readdirSync(directory, {
        recursive: true,
        encoding: "utf8",
        withFileTypes: false,
      })
        .sort()
        .map((name) => ({
          name,
          bytes: lstatSync(join(directory, name)).isDirectory()
            ? null
            : readFileSync(join(directory, name)),
        }));
    const before = localRecords();
    const mismatch = yield* Effect.flip(
      provider.run(
        "reconcile-rollback-self",
        directory,
        expectedReceipt.deployment,
        approval,
      ),
    );
    expect(mismatch.phase).toBe("unconfirmed");
    const reconcile = Effect.gen(function* () {
      const first = provider.requests.length;
      const response = yield* provider.run(
        "reconcile-rollback-self",
        directory,
        deployment,
        approval,
      );
      expect(provider.requests.slice(first)).toContainEqual({
        method: "GET",
        url: deploymentsUrl,
      });
      return yield* decodeReceipt(response);
    });
    const receipt = yield* reconcile;
    const timing = beginComparison(yield* Clock.Clock);
    const { ownerAfter } = timing;
    timing.early.suspend();
    expect(ownerAfter).toBeGreaterThanOrEqual(saved.recordedAt);
    expect(receipt).toEqual(
      yield* Schema.decodeUnknownEffect(SwitchReceipt)(expectedReceipt),
    );
    expect(receipt.version).toBe(servedVersion);
    expect(yield* reconcile).toEqual(receipt);
    expect(provider.requests.filter(({ method }) => method !== "GET")).toEqual([
      { url: deploymentsUrl, method: "POST" },
    ]);
    expect(localRecords()).toEqual(before);
    expect(readFileSync(plan)).toEqual(incident.planBytes);

    // Advance only the simulated browser and probe past the checkpoint.
    // The operator, JWT verifier and coordinator keep their own clocks.
    const clock = yield* TestClock.make();
    yield* clock.setTime(ownerAfter + 1);
    const probe = (observation: typeof stale) =>
      runLockoutProbe(directory, {
        expected: retained,
        bundle: restored.bundle,
        fetch: restored.fetch,
        ownerAfter,
        observation,
      }).pipe(Effect.provideService(Clock.Clock, clock));
    const observe = (id: typeof servedVersion | null) =>
      observeOwner(id).pipe(Effect.provideService(Clock.Clock, clock));
    const project = (report?: Effect.Success<ReturnType<typeof probe>>) =>
      projectLockoutIncident({
        ...incident,
        recovery: { receipt, ownerAfter, probe: report },
      });
    const old = yield* probe(stale);
    const wrong = yield* probe(yield* observe(promoted));
    expect(old.checks.ownerSignIn.reason).toBe(
      "owner-observation-outside-window",
    );
    expect(wrong.checks.ownerSignIn.reason).toBe(
      "owner-observation-version-mismatch",
    );
    const noVersion = yield* observe(null);
    expect(noVersion).toMatchObject({
      kind: "identity",
      principal: lockoutTarget.owner,
      read: true,
    });
    expect(noVersion.observedAt).toBeGreaterThan(ownerAfter);
    expect(noVersion).not.toHaveProperty("servedVersion");
    const incomplete = yield* probe(noVersion);
    expect(incomplete.checks.servedVersion.verdict).toBe("pass");
    expect(incomplete.checks.ownerSignIn.reason).toBe(
      "owner-observation-version-unconfirmed",
    );
    for (const report of [undefined, old, wrong, incomplete]) {
      expect(yield* project(report)).toMatchObject({
        incident: "confirmed",
        nextAction: "verify-recovery",
        recovery: {
          status: "unknown",
          receipt,
          reason: report
            ? "recovery-probe-unconfirmed"
            : "recovery-probe-unavailable",
        },
      });
    }
    const identity = yield* restored.observe.pipe(
      Effect.provideService(Clock.Clock, clock),
    );
    expect(identity).toMatchObject({
      kind: "identity",
      principal: lockoutTarget.owner,
      read: true,
      servedVersion: receipt.version,
    });
    expect(identity.observedAt).toBeGreaterThan(ownerAfter);
    const fresh = yield* probe(identity);
    yield* held(restored);
    expect(fresh).toMatchObject({
      ownerAfter,
      outcome: "passed",
      checks: {
        protectedRoute: { verdict: "pass" },
        ownerSignIn: { verdict: "pass" },
        moduleDigest: { verdict: "pass" },
        servedVersion: { verdict: "pass" },
      },
    });
    for (const missing of [
      { ownerAfter, probe: fresh },
      { ownerAfter, probe: fresh, receipt: promotion },
      {
        ownerAfter,
        probe: fresh,
        receipt: { ...receipt, deployment: promotionHistory[1]?.id },
      },
      {
        ownerAfter,
        probe: fresh,
        receipt: { ...receipt, deployment: promotion.deployment },
      },
      { ownerAfter, probe: fresh, receipt: { ...receipt, version: promoted } },
      {
        ownerAfter,
        probe: fresh,
        receipt: { ...receipt, approval: "0".repeat(64) },
      },
    ]) {
      expect(
        yield* projectLockoutIncident({ ...incident, recovery: missing }),
      ).toMatchObject({
        incident: "confirmed",
        failure,
        nextAction: "verify-recovery",
        recovery: {
          status: "unknown",
          reason: "rollback-unconfirmed",
          receipt: null,
        },
      });
    }
    expect(
      yield* projectLockoutIncident({
        ...incident,
        recovery: { receipt, probe: fresh },
      }),
    ).toMatchObject({
      nextAction: "verify-recovery",
      recovery: {
        status: "unknown",
        reason: "recovery-checkpoint-unconfirmed",
      },
    });
    expect(yield* project(fresh)).toMatchObject({
      advisory: true,
      incident: "confirmed",
      incidentId: deployment,
      failure,
      recovery: { status: "verified", receipt, probe: fresh },
      nextAction: "reconcile-coordinator",
    });
    expect(yield* reconcile).toEqual(receipt);
    const replay = yield* reconcileWriter(
      {
        dispatch: saved,
        receipt,
        ownerAfter,
        identity,
        probe: fresh,
        history: provider.lastDeploymentRead(),
      },
      stale,
      wrong,
      fault,
      timing,
    );
    return Effect.fnUntraced(function* (handoff?: "suspend") {
      yield* held(yield* activeGateway(provider, retained, host));
      yield* replay(handoff);
    });
  });
  return { incidentEvidence, recover };
});
