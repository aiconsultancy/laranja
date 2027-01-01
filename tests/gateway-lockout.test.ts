import { expect, test } from "bun:test";
import { chmodSync, readFileSync, readdirSync, symlinkSync } from "node:fs";
import { basename, join } from "node:path";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { SwitchReceipt } from "../src/hosts/gateway-update-history.ts";
import { gatewayVersionHeader, Version } from "../src/hosts/gateway-version.ts";
import { projectLockoutIncident } from "../tools/lockout-incident.ts";
import {
  approve,
  candidate,
  changedBundle,
  deploymentsUrl,
  expectedMutation,
  expectedReceipt,
  gatewayProvider,
  lostRollbackReply,
  operatorDirectory,
  promotionHistory,
  retained,
  rollbackHistory,
} from "./gateway-lockout-fixture.ts";
import {
  lockoutTarget,
  observeOwner,
  readOwner,
  runLockoutProbe,
  runLockoutReport,
} from "./lockout-probe-fixture.ts";

const receipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(SwitchReceipt),
  { onExcessProperty: "error" },
);
const switchReceipt = Schema.decodeUnknownEffect(SwitchReceipt);
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const servedVersionOf = Schema.decodeUnknownEffect(Version);
// Both versions of an update must agree on the optional import credential.
const withImportCredential = (bindings: typeof candidate.bundle.bindings) =>
  bindings.map((entry) =>
    entry.type === "version_metadata"
      ? { name: "GITHUB_IMPORT_TOKEN", type: "secret_text" }
      : entry,
  );

test("owner identity and version in an unsuccessful or partial response cannot establish access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const status of [201, 206, 302, 404, 429, 500, 503]) {
        const response = Response.json(
          { principal: lockoutTarget.owner, read: true },
          {
            status,
            headers: { [gatewayVersionHeader]: retained.version },
          },
        );
        expect(yield* Effect.flip(readOwner(response))).toBe(
          "owner-response-unconfirmed",
        );
        expect(response.bodyUsed).toBe(false);
      }
    }),
  ));

test("keeps one lockout incident through an interrupted rollback and fresh owner sign-in", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 6, 1, 12));
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    const planBytes = readFileSync(plan);
    const promotion = yield* switchReceipt({
      action: "promoted",
      approval: expectedReceipt.approval,
      deployment: promotionHistory[0]?.id,
      version: candidate.version,
    });
    const incidentInputs = {
      target: lockoutTarget,
      approval: promotion.approval,
      deployment: promotion.deployment,
      planBytes,
      promotion,
    };
    const priorOwnerObservation = yield* observeOwner(retained.version);
    yield* TestClock.adjust("1 second");
    const lost = yield* lostRollbackReply;
    const provider = gatewayProvider({ afterCommit: lost.afterCommit });
    const promotedVersion = yield* servedVersionOf(provider.activeVersion());
    const promotedProbe = {
      expected: candidate,
      servedVersion: promotedVersion,
      bundle: candidate.bundle,
    };
    const absent = yield* runLockoutProbe(directory, promotedProbe);
    const unconfirmed = yield* projectLockoutIncident({
      ...incidentInputs,
      failure: absent,
    });
    expect(unconfirmed).toMatchObject({
      incidentId: promotion.deployment,
      incident: "unknown",
      nextAction: "confirm-incident",
    });
    // A versionless browser denial can predate the deployment, even while
    // the verifier is already reaching the candidate.
    const earlierDenial = yield* observeOwner(retained.version, "refused");
    const promotedAt = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust("1 second");
    const mixed = yield* runLockoutProbe(directory, {
      ...promotedProbe,
      observation: earlierDenial,
    });
    expect(
      yield* projectLockoutIncident({ ...incidentInputs, failure: mixed }),
    ).toMatchObject({
      incident: "confirmed",
      denialScope: "origin",
    });
    const guarded = yield* runLockoutProbe(directory, {
      ...promotedProbe,
      ownerAfter: promotedAt,
      observation: earlierDenial,
    });
    expect(guarded.outcome).toBe("unknown");
    const failed = yield* runLockoutProbe(directory, {
      ...promotedProbe,
      ownerAfter: promotedAt,
      observation: yield* observeOwner(promotedVersion, "refused"),
    });
    expect(failed).toMatchObject({
      outcome: "failed",
      checks: {
        publicHttp: { verdict: "pass" },
        servedVersion: { verdict: "pass" },
        moduleDigest: { verdict: "pass" },
        ownerSignIn: { verdict: "fail", reason: "gateway-denied" },
      },
    });
    const failedInputs = { ...incidentInputs, failure: failed };
    const reported = yield* projectLockoutIncident(failedInputs);
    expect(reported).toMatchObject({
      advisory: true,
      incidentId: promotion.deployment,
      incident: "confirmed",
      denialScope: "origin",
      nextAction: "verify-recovery",
      recovery: { status: "unknown" },
    });
    expect(reported.failure).toEqual(failed);

    yield* TestClock.adjust("1 second");
    yield* lost.interrupt(
      provider.run("rollback-self", directory, promotion.deployment),
    );
    expect(provider.activeVersion()).toBe(expectedReceipt.version);
    const files = readdirSync(directory).sort();

    const reconcile = provider.run(
      "reconcile-rollback-self",
      directory,
      promotion.deployment,
    );
    const rawReceipt = yield* reconcile;
    const recoveredReceipt = yield* receipt(rawReceipt);
    expect(recoveredReceipt).toEqual(yield* switchReceipt(expectedReceipt));
    expect(yield* receipt(yield* reconcile)).toEqual(recoveredReceipt);
    expect(readdirSync(directory).sort()).toEqual(files);
    expect(readFileSync(plan)).toEqual(planBytes);
    expect(provider.requests.filter(({ method }) => method !== "GET")).toEqual([
      { url: deploymentsUrl, method: "POST" },
    ]);
    expect(provider.mutations).toEqual([expectedMutation]);
    expect(provider.unexpected).toEqual([]);

    const ownerAfter = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust("1 second");
    const probe = {
      expected: retained,
      servedVersion: yield* servedVersionOf(provider.activeVersion()),
      bundle: retained.bundle,
      ownerAfter,
    };
    const stale = yield* runLockoutProbe(directory, {
      ...probe,
      observation: priorOwnerObservation,
    });
    expect(stale.outcome).toBe("unknown");
    expect(stale.checks.ownerSignIn).toMatchObject({
      verdict: "unknown",
      reason: "owner-observation-outside-window",
    });
    const fresh = yield* runLockoutProbe(directory, {
      ...probe,
      observation: yield* observeOwner(probe.servedVersion),
    });
    expect(fresh.outcome).toBe("passed");
    const recovery = { receipt: recoveredReceipt, ownerAfter };
    const receiptOnly = yield* projectLockoutIncident({
      ...failedInputs,
      recovery,
    });
    const staleRecovery = yield* projectLockoutIncident({
      ...failedInputs,
      recovery: { ...recovery, probe: stale },
    });
    const mismatchedCheckpoint = yield* projectLockoutIncident({
      ...failedInputs,
      recovery: { ...recovery, ownerAfter: ownerAfter + 1, probe: fresh },
    });
    for (const pending of [receiptOnly, staleRecovery, mismatchedCheckpoint]) {
      expect(pending).toMatchObject({
        incidentId: reported.incidentId,
        incident: "confirmed",
        nextAction: "verify-recovery",
        recovery: { status: "unknown", receipt: recoveredReceipt },
      });
      expect(pending.failure).toEqual(failed);
    }
    const recovered = yield* projectLockoutIncident({
      ...failedInputs,
      recovery: { ...recovery, probe: fresh },
    });
    expect(recovered).toMatchObject({
      advisory: true,
      incidentId: reported.incidentId,
      incident: "confirmed",
      nextAction: "close-incident",
      recovery: { status: "verified", receipt: recoveredReceipt, probe: fresh },
    });
    expect(recovered.failure).toEqual(failed);
    const redacted = yield* encodeJson(recovered);
    for (const privateValue of Object.values(lockoutTarget)) {
      expect(redacted).not.toContain(privateValue);
    }

    const pins = {
      target: lockoutTarget,
      approval: promotion.approval,
      deployment: promotion.deployment,
    };
    const reportFiles = {
      "pins.json": yield* encodeJson({ ...pins, ownerAfter }),
      "plan.json": planBytes,
      "promotion.json": yield* encodeJson(promotion),
      "failure.json": yield* encodeJson(failed),
      "rollback.json": rawReceipt,
    };
    for (const partial of [pins, { ...pins, ownerAfter: String(ownerAfter) }]) {
      expect(
        yield* runLockoutReport(directory, {
          ...reportFiles,
          "pins.json": yield* encodeJson(partial),
        }),
      ).toMatchObject({
        report: {
          incidentId: promotion.deployment,
          failure: failed,
          recovery: {
            status: "unknown",
            reason: "recovery-checkpoint-unconfirmed",
            receipt: recoveredReceipt,
          },
        },
        exitCode: 2,
      });
    }
    expect(yield* runLockoutReport(directory, reportFiles)).toEqual({
      report: receiptOnly,
      stderr: "",
      exitCode: 2,
    });
    const refused = yield* runLockoutProbe(directory, {
      ...probe,
      observation: yield* observeOwner(probe.servedVersion, "refused"),
      refuseVerifier: true,
    });
    expect(refused.checks.servedVersion.verdict).toBe("unknown");
    expect(
      yield* runLockoutReport(directory, {
        ...reportFiles,
        "recovery.json": yield* encodeJson(refused),
      }),
    ).toMatchObject({
      report: {
        nextAction: "investigate-owner-access",
        recovery: {
          status: "denied",
          denialScope: "origin",
          versionVerified: false,
          receipt: recoveredReceipt,
          probe: refused,
        },
      },
      exitCode: 1,
    });
    expect(
      yield* runLockoutReport(directory, {
        ...reportFiles,
        "recovery.json": yield* encodeJson(fresh),
      }),
    ).toEqual({ report: recovered, stderr: "", exitCode: 0 });
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped, Effect.runPromise));

test("an active promotion or incomplete history leaves rollback unconfirmed", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    for (const provider of [
      gatewayProvider(),
      gatewayProvider({ initialHistory: rollbackHistory.slice(0, 2) }),
    ]) {
      const error = yield* Effect.flip(
        provider.run("reconcile-rollback-self", directory),
      );
      expect(error.phase).toBe("unconfirmed");
      expect(provider.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(provider.unexpected).toEqual([]);
      expect(readdirSync(directory)).toEqual([basename(plan)]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("verify the retained bundle before a switch or a reconciliation", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    const { modules, bindings } = retained.bundle;
    for (const command of [
      "reconcile-rollback-self",
      "rollback-self",
      "promote-self",
    ] as const) {
      for (const retainedBundle of [
        changedBundle,
        {
          ...retained.bundle,
          modules: [
            ...modules,
            ...modules.map((entry) => ({ ...entry, name: "extra.mjs" })),
          ],
        },
        {
          ...retained.bundle,
          bindings: withImportCredential(bindings),
        },
        {
          ...retained.bundle,
          modules: modules.map((entry) => ({
            ...entry,
            content_base64: entry.content_base64 + "!!!!",
          })),
        },
      ]) {
        const provider = gatewayProvider({
          initialHistory:
            command === "reconcile-rollback-self"
              ? rollbackHistory
              : promotionHistory,
          retainedBundle,
        });
        const error = yield* Effect.flip(provider.run(command, directory));
        expect(error.phase).toBe("update");
        expect(
          provider.requests.some(({ url }) =>
            url.includes("/versions/" + retained.version),
          ),
        ).toBe(true);
        expect(
          provider.requests.every(
            ({ method, url }) => method === "GET" && url !== deploymentsUrl,
          ),
        ).toBe(true);
        expect(provider.unexpected).toEqual([]);
      }
      if (command === "reconcile-rollback-self")
        expect(readdirSync(directory)).toEqual([basename(plan)]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  {
    change: "module count",
    patch: {
      modules: candidate.bundle.modules.flatMap((entry) => [
        entry,
        { ...entry, name: "extra.mjs" },
      ]),
    },
  },
  {
    change: "noncanonical module encoding",
    patch: {
      modules: candidate.bundle.modules.map((entry) => ({
        ...entry,
        content_base64: entry.content_base64 + "!!!!",
      })),
    },
  },
  {
    change: "module bytes",
    patch: {
      modules: candidate.bundle.modules.map((entry) => ({
        ...entry,
        content_base64: Buffer.from("export default {};").toString("base64"),
      })),
    },
  },
  {
    change: "STORE bucket",
    patch: {
      bindings: candidate.bundle.bindings.map((binding) =>
        binding.bucket_name !== undefined
          ? { ...binding, bucket_name: "different-synthetic-store" }
          : binding,
      ),
    },
  },
  {
    change: "import credential binding",
    patch: {
      bindings: withImportCredential(candidate.bundle.bindings),
    },
  },
])(
  "rollback and reconciliation reject changed promoted $change without a deployment",
  ({ patch }) =>
    Effect.gen(function* () {
      const directory = yield* operatorDirectory;
      const plan = approve(directory);
      const provider = gatewayProvider({
        initialHistory: rollbackHistory,
        promotedBundle: { ...candidate.bundle, ...patch },
      });
      const error = yield* Effect.flip(
        provider.run("reconcile-rollback-self", directory),
      );
      expect(error.phase).toBe("update");
      expect(provider.requests.length).toBeGreaterThan(0);
      expect(provider.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(provider.unexpected).toEqual([]);
      expect(readdirSync(directory)).toEqual([basename(plan)]);
      // A rollback takes a local runner lock even on refusal. Reconciliation
      // above must leave the operator directory untouched.
      const active = gatewayProvider({
        promotedBundle: { ...candidate.bundle, ...patch },
      });
      expect(
        (yield* Effect.flip(active.run("rollback-self", directory))).phase,
      ).toBe("update");
      expect(active.mutations).toEqual([]);
      expect(active.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(active.unexpected).toEqual([]);
      expect(readdirSync(directory).sort()).toEqual(
        [basename(plan), "runner.sqlite"].sort(),
      );
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("reconciliation reads only a private, unlinked directory", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    approve(directory);
    const other = yield* operatorDirectory;
    const linked = join(other, "linked");
    symlinkSync(directory, linked);
    const provider = gatewayProvider({ initialHistory: rollbackHistory });
    const reconcile = (path: string) =>
      provider.run("reconcile-rollback-self", path);
    for (const mode of [0o755, 0o770, 0o1700]) {
      chmodSync(directory, mode);
      expect((yield* Effect.flip(reconcile(directory))).phase).toBe("update");
    }
    chmodSync(directory, 0o700);
    for (const path of [linked, join(other, "missing")])
      expect((yield* Effect.flip(reconcile(path))).phase).toBe("update");
    expect(provider.requests).toEqual([]);
    expect(yield* reconcile(directory)).toContain("rolled-back");
  }).pipe(Effect.scoped, Effect.runPromise));

test("reconciliation rejects changed approval bytes before contacting the provider", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    approve(directory, "\n");
    const provider = gatewayProvider({ initialHistory: rollbackHistory });
    const error = yield* Effect.flip(
      provider.run("reconcile-rollback-self", directory),
    );
    expect(error.phase).toBe("update");
    expect(provider.requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));
