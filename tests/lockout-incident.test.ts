import { expect, test } from "bun:test";

import { DateTime, Effect, Schema } from "effect";

import { approval as Approval } from "../src/hosts/platform-receipts.ts";
import {
  projectLockoutIncident,
  type LockoutIncidentEvidence,
} from "../tools/lockout-incident.ts";
import {
  OwnerTarget,
  TargetFingerprint,
  targetFingerprint,
} from "../tools/owner-access-probe.ts";
import {
  approve,
  candidate,
  expectedReceipt,
  operatorDirectory,
  promotionHistory,
  retained,
} from "./gateway-lockout-fixture.ts";

const target = Schema.decodeSync(OwnerTarget)({
  origin: "https://deploy.example.test",
  issuer: "https://team-example.cloudflareaccess.com",
  owner: "user:synthetic-owner",
});
const promotion = {
  approval: expectedReceipt.approval,
  deployment: promotionHistory[0]?.id,
  version: candidate.version,
  action: "promoted",
} as const;
const ownerAfter = 1_798_286_400_000;
const iso = (millis: number) => DateTime.formatIso(DateTime.makeUnsafe(millis));
const passing = (status: number | null) => ({
  verdict: "pass",
  reason: null,
  status,
});
const ownerPass = { ...passing(null), method: "manual-browser" };
const ownerDenied = {
  verdict: "fail",
  reason: "gateway-denied",
  status: 403,
  method: "manual-browser",
};
const healthy = {
  publicHttp: passing(200),
  protectedRoute: passing(302),
  servedVersion: passing(200),
  moduleDigest: passing(null),
};
const report = (version: typeof candidate | typeof retained) => ({
  advisory: true,
  targetFingerprint: targetFingerprint({
    ...target,
    version: version.version,
    digest: version.digest,
  }),
});
const failure = {
  ...report(candidate),
  observedAt: iso(ownerAfter - 1),
  ownerAfter: null,
  outcome: "failed",
  checks: { ...healthy, ownerSignIn: ownerDenied },
};
const recovery = {
  receipt: expectedReceipt,
  ownerAfter,
  probe: {
    ...report(retained),
    observedAt: iso(ownerAfter + 1),
    ownerAfter,
    outcome: "passed",
    checks: { ...healthy, ownerSignIn: ownerPass },
  },
};
const evidence = Effect.gen(function* () {
  const directory = yield* operatorDirectory;
  const planPath = approve(directory);
  const planBytes = yield* Effect.promise(() => Bun.file(planPath).bytes());
  return {
    target,
    approval: promotion.approval,
    deployment: promotion.deployment,
    planBytes,
    promotion,
    failure,
  } satisfies LockoutIncidentEvidence;
});

test("keeps one redacted incident and requires coordinator reconciliation after recovery", () =>
  Effect.gen(function* () {
    const original = yield* evidence;
    const before = yield* projectLockoutIncident(original);
    expect(before).toMatchObject({
      advisory: true,
      incidentId: original.deployment,
      incident: "confirmed",
      failure,
      recovery: { status: "unknown", reason: "rollback-unconfirmed" },
      nextAction: "verify-recovery",
    });

    for (const [reason, scope] of [
      ["access-denied", "origin"],
      ["identity-mismatch", "worker-version"],
      ["gateway-read-denied", "worker-version"],
    ]) {
      const ownerSignIn = { ...ownerDenied, reason, status: null };
      const incident = yield* projectLockoutIncident({
        ...original,
        failure: { ...failure, checks: { ...failure.checks, ownerSignIn } },
      });
      expect(incident).toMatchObject({
        incident: "confirmed",
        denialScope: scope,
      });
    }

    const after = yield* projectLockoutIncident({ ...original, recovery });
    expect(after).toMatchObject({
      incidentId: before.incidentId,
      incident: "confirmed",
      failure,
      recovery: {
        status: "verified",
        receipt: expectedReceipt,
        probe: recovery.probe,
      },
      nextAction: "reconcile-coordinator",
    });
    const serialized = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(after);
    for (const privateValue of Object.values(target))
      expect(serialized).not.toContain(privateValue);
  }).pipe(Effect.scoped, Effect.runPromise));

test("leaves unlinked, missing or inconsistent incident evidence unknown", () =>
  Effect.gen(function* () {
    const original = yield* evidence;
    const contradictions = [
      { planBytes: new TextEncoder().encode(" ") },
      { approval: "a".repeat(64) },
      { deployment: expectedReceipt.deployment },
      { promotion: { ...promotion, approval: "a".repeat(64) } },
      { promotion: { ...promotion, version: retained.version } },
      { promotion: { ...promotion, action: "rolled-back" } },
      { failure: undefined },
      { failure: { ...failure, outcome: "passed" } },
      { failure: { ...failure, observedAt: "not-an-instant" } },
      {
        failure: {
          ...failure,
          targetFingerprint: recovery.probe.targetFingerprint,
        },
      },
      { failure: { ...failure, unexpected: target.owner } },
      {
        failure: {
          ...failure,
          checks: {
            ...failure.checks,
            ownerSignIn: { ...ownerDenied, reason: "digest-mismatch" },
          },
        },
      },
      {
        failure: {
          ...failure,
          checks: {
            ...failure.checks,
            servedVersion: {
              verdict: "fail",
              reason: "version-mismatch",
              status: 200,
            },
          },
        },
      },
    ];
    for (const contradictory of contradictions) {
      expect(
        yield* projectLockoutIncident({
          ...original,
          ...contradictory,
          recovery,
        }),
      ).toMatchObject({
        incident: "unknown",
        failure: null,
        recovery: { status: "unknown" },
        nextAction: "confirm-incident",
      });
    }

    const whitespace = yield* projectLockoutIncident({
      ...original,
      planBytes: Buffer.concat([original.planBytes, Buffer.from("\n")]),
    });
    expect(whitespace).toMatchObject({
      incidentId: original.deployment,
      incident: "unknown",
      reason: "approved-plan-unconfirmed",
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("retains the original failure when the rollback receipt does not match", () =>
  Effect.gen(function* () {
    const original = yield* evidence;
    for (const receipt of [
      undefined,
      { ...expectedReceipt, approval: "a".repeat(64) },
      { ...expectedReceipt, action: "promoted" },
      { ...expectedReceipt, deployment: original.deployment },
      { ...expectedReceipt, version: candidate.version },
      { ...expectedReceipt, unexpected: target.owner },
    ]) {
      expect(
        yield* projectLockoutIncident({
          ...original,
          recovery: { ...recovery, receipt },
        }),
      ).toMatchObject({
        incidentId: original.deployment,
        incident: "confirmed",
        failure,
        recovery: {
          status: "unknown",
          reason: "rollback-unconfirmed",
          receipt: null,
        },
        nextAction: "verify-recovery",
      });
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("keeps a matching rollback receipt advisory when the restored access evidence is missing or stale", () =>
  Effect.gen(function* () {
    const original = yield* evidence;
    for (const gap of [
      { ownerAfter: undefined },
      { ownerAfter: ownerAfter + 1 },
      { ownerAfter: ownerAfter - 2 },
      { probe: undefined },
      { probe: { ...recovery.probe, ownerAfter: null } },
      { probe: { ...recovery.probe, observedAt: iso(ownerAfter) } },
      {
        probe: {
          ...recovery.probe,
          targetFingerprint: failure.targetFingerprint,
        },
      },
      {
        probe: {
          ...recovery.probe,
          checks: { ...recovery.probe.checks, publicHttp: passing(500) },
        },
      },
      {
        probe: {
          ...recovery.probe,
          checks: { ...recovery.probe.checks, protectedRoute: passing(200) },
        },
      },
    ]) {
      expect(
        yield* projectLockoutIncident({
          ...original,
          recovery: { ...recovery, ...gap },
        }),
      ).toMatchObject({
        incidentId: original.deployment,
        incident: "confirmed",
        failure,
        recovery: { status: "unknown", receipt: expectedReceipt },
        nextAction: "verify-recovery",
      });
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("a fresh denial after rollback needs independent access repair", () =>
  Effect.gen(function* () {
    const probe = {
      ...recovery.probe,
      outcome: "failed",
      checks: { ...recovery.probe.checks, ownerSignIn: ownerDenied },
    };
    expect(
      yield* projectLockoutIncident({
        ...(yield* evidence),
        recovery: { ...recovery, probe },
      }),
    ).toMatchObject({
      failure,
      recovery: { status: "denied", receipt: expectedReceipt, probe },
      nextAction: "investigate-owner-access",
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("probe fingerprints round trip as a distinct domain value", () => {
  const encoded = Schema.encodeSync(TargetFingerprint)(
    failure.targetFingerprint,
  );
  expect(Schema.decodeSync(TargetFingerprint)(encoded)).toBe(
    failure.targetFingerprint,
  );
  expect(Schema.decodeOption(TargetFingerprint)("not-a-digest")._tag).toBe(
    "None",
  );

  const assertDistinct = (digest: typeof Approval.Type) => digest;
  // @ts-expect-error A probe target fingerprint cannot approve a gateway plan.
  void assertDistinct(failure.targetFingerprint);
});
