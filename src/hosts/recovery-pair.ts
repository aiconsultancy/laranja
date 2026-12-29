import { lstatSync } from "node:fs";
import { join, resolve } from "node:path";

import { Effect, Schema } from "effect";

import { PlanError, Revision } from "../preview-plan/index.ts";
import { publish, read, sha } from "./build.ts";
import { gatewayVersionBinding } from "./gateway-version.ts";
import {
  CoordinatorManifest,
  SelfManifest,
  isLinuxCli,
  loadPair,
} from "./self-build.ts";

const sha256 = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
export const RecoveryApproval = sha256.pipe(Schema.brand("RecoveryApproval"));
const ManifestDigest = sha256.pipe(Schema.brand("ManifestDigest"));

const workerCompatibility = {
  mainModule: Schema.Literal("gateway.mjs"),
  compatibilityDate: Schema.Literal("2026-01-01"),
  compatibilityFlags: Schema.Tuple([Schema.Literal("nodejs_compat")]),
};
const PilotWorker = Schema.Struct({
  ...workerCompatibility,
  entrypoint: Schema.Literal("src/hosts/gateway.ts"),
  requiredBindings: Schema.Struct({
    STORE: Schema.Literal("r2_bucket"),
    ACCESS_POLICY: Schema.Literal("secret_text"),
  }),
  optionalBindings: Schema.Struct({
    GITHUB_IMPORT_TOKEN: Schema.Literal("secret_text"),
    [gatewayVersionBinding]: Schema.Literal("version_metadata"),
  }),
});
const CoordinatorWorker = Schema.Struct({
  ...workerCompatibility,
  entrypoint: Schema.Literal("engineering/coordinator/trusted.ts"),
  requiredBindings: Schema.Struct({
    ENVIRONMENT: Schema.Struct({
      type: Schema.Literal("durable_object_namespace"),
      className: Schema.Literal("TrustedHost"),
      sqlite: Schema.Literal(true),
    }),
    PROVIDER: Schema.Literal("r2_bucket"),
    STORE: Schema.Literal("r2_bucket"),
    CONTROL: Schema.Literal("r2_bucket"),
    INDEX: Schema.Literal("d1"),
    HANDOVER: Schema.Literal("plain_text"),
  }),
});
const commonWorker = {
  mainModule: "gateway.mjs",
  compatibilityDate: "2026-01-01",
  compatibilityFlags: ["nodejs_compat"],
} as const;
const pilotWorker = PilotWorker.make({
  ...commonWorker,
  entrypoint: "src/hosts/gateway.ts",
  requiredBindings: { STORE: "r2_bucket", ACCESS_POLICY: "secret_text" },
  optionalBindings: {
    GITHUB_IMPORT_TOKEN: "secret_text",
    [gatewayVersionBinding]: "version_metadata",
  },
});
const coordinatorWorker = CoordinatorWorker.make({
  ...commonWorker,
  entrypoint: "engineering/coordinator/trusted.ts",
  requiredBindings: {
    ENVIRONMENT: {
      type: "durable_object_namespace",
      className: "TrustedHost",
      sqlite: true,
    },
    PROVIDER: "r2_bucket",
    STORE: "r2_bucket",
    CONTROL: "r2_bucket",
    INDEX: "d1",
    HANDOVER: "plain_text",
  },
});
export const RecoveryPlan = Schema.Struct({
  version: Schema.Literal(1),
  pilot: Schema.Struct({
    manifest: SelfManifest,
    manifestDigest: ManifestDigest,
    worker: PilotWorker,
  }),
  coordinator: Schema.Struct({
    manifest: CoordinatorManifest,
    manifestDigest: ManifestDigest,
    worker: CoordinatorWorker,
  }),
});
const codec = Schema.fromJsonString(RecoveryPlan);
const unavailable = () => PlanError.make({ phase: "store" });
const refused = () => PlanError.make({ phase: "update" });
const compatibilityMatches = ({
  pilot,
  coordinator,
}: typeof RecoveryPlan.Type) =>
  pilot.manifest.head === coordinator.manifest.head &&
  pilot.manifest.arch === coordinator.manifest.arch &&
  pilot.manifest.fingerprint !== coordinator.manifest.fingerprint &&
  pilot.manifest.moduleDigest !== coordinator.manifest.moduleDigest &&
  pilot.manifestDigest !== coordinator.manifestDigest;
const encodePlan = (plan: typeof RecoveryPlan.Type) =>
  Schema.encodeEffect(codec)(plan).pipe(
    Effect.map((line) => Buffer.from(line)),
    Effect.mapError(refused),
  );

export const checkRecoveryDirectory = Effect.fn("recovery.directory")(
  function* (dir: string) {
    const root = resolve(dir);
    const isPrivate = yield* Effect.try({
      try: () => {
        const stat = lstatSync(root);
        return (
          stat.isDirectory() &&
          stat.uid === process.getuid?.() &&
          (stat.mode & 0o7777) === 0o700
        );
      },
      catch: unavailable,
    });
    if (!isPrivate) return yield* unavailable();
    return root;
  },
);

const loadPilot = Effect.fn("recovery.loadPilot")(function* (
  root: string,
  head: typeof Revision.Type,
  fingerprint: typeof SelfManifest.Type.fingerprint,
) {
  const dir = yield* checkRecoveryDirectory(join(root, "pilot"));
  const retained = yield* loadPair(dir, head, fingerprint);
  if (!isLinuxCli(retained.cli, retained.manifest.arch))
    return yield* refused();
  return {
    pilot: {
      manifest: retained.manifest,
      manifestDigest: ManifestDigest.make(sha(retained.manifestBytes)),
      worker: pilotWorker,
    },
    pilotPaths: {
      manifestPath: retained.manifestPath,
      workerPath: retained.workerPath,
      cliPath: retained.cliPath,
    },
  };
});

const loadRecovery = Effect.fn("recovery.load")(function* (
  root: string,
  head: typeof Revision.Type,
  pilotFingerprint: typeof SelfManifest.Type.fingerprint,
  coordinatorFingerprint: typeof CoordinatorManifest.Type.fingerprint,
) {
  if (pilotFingerprint === coordinatorFingerprint) return yield* refused();
  const coordinatorDir = yield* checkRecoveryDirectory(
    join(root, "coordinator"),
  );
  const { pilot, pilotPaths } = yield* loadPilot(root, head, pilotFingerprint);
  const coordinator = yield* loadPair(
    coordinatorDir,
    head,
    coordinatorFingerprint,
    "coordinator",
  );
  if (!isLinuxCli(coordinator.cli, coordinator.manifest.arch))
    return yield* refused();
  const plan = RecoveryPlan.make({
    version: 1,
    pilot,
    coordinator: {
      manifest: coordinator.manifest,
      manifestDigest: ManifestDigest.make(sha(coordinator.manifestBytes)),
      worker: coordinatorWorker,
    },
  });
  if (!compatibilityMatches(plan)) return yield* refused();
  return {
    plan,
    pilotPaths,
    coordinatorPaths: [
      coordinator.manifestPath,
      coordinator.workerPath,
      coordinator.cliPath,
    ],
  };
});

export const planRecovery = Effect.fn("recovery.plan")(function* (
  dir: string,
  head: typeof Revision.Type,
  pilotFingerprint: typeof SelfManifest.Type.fingerprint,
  coordinatorFingerprint: typeof CoordinatorManifest.Type.fingerprint,
) {
  const root = yield* checkRecoveryDirectory(dir);
  const { plan } = yield* loadRecovery(
    root,
    head,
    pilotFingerprint,
    coordinatorFingerprint,
  );
  const bytes = yield* encodePlan(plan);
  const approval = RecoveryApproval.make(sha(bytes));
  yield* Effect.try({
    try: () => publish(join(root, approval + ".json"), bytes),
    catch: unavailable,
  });
  return { approval, plan };
});

const checkedRecovery = Effect.fn("recovery.verify")(function* (
  dir: string,
  approval: typeof RecoveryApproval.Type,
  mode?: "pilot-only",
) {
  const root = yield* checkRecoveryDirectory(dir);
  const planPath = join(root, approval + ".json");
  const bytes = yield* Effect.try({
    try: () => read(planPath),
    catch: unavailable,
  });
  if (!bytes || sha(bytes) !== approval) return yield* refused();
  const declared = yield* Schema.decodeEffect(codec)(bytes.toString(), {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(refused));
  if (!compatibilityMatches(declared)) return yield* refused();
  const { head, fingerprint } = declared.pilot.manifest;
  const loaded =
    mode === "pilot-only"
      ? yield* loadPilot(root, head, fingerprint).pipe(
          Effect.map(({ pilot, pilotPaths }) => ({
            plan: { ...declared, pilot },
            pilotPaths,
            coordinatorPaths: [],
          })),
        )
      : yield* loadRecovery(
          root,
          head,
          fingerprint,
          declared.coordinator.manifest.fingerprint,
        );
  const confirmed = yield* encodePlan(loaded.plan);
  if (!bytes.equals(confirmed)) return yield* refused();
  const result = {
    approval,
    pilot: { ...loaded.plan.pilot, ...loaded.pilotPaths },
  };
  return {
    result:
      mode === "pilot-only" ? { ...result, pilotOnly: true as const } : result,
    files: [
      planPath,
      ...Object.values(loaded.pilotPaths),
      ...loaded.coordinatorPaths,
    ],
  };
});

export const verifyRecovery = (...args: Parameters<typeof checkedRecovery>) =>
  Effect.map(checkedRecovery(...args), ({ result }) => result);

// Custody checks need the exact paths read by the full verifier. Keep these
// details out of the existing recovery command's response.
export const verifiedRecoveryFiles = (
  dir: string,
  approval: typeof RecoveryApproval.Type,
) => Effect.map(checkedRecovery(dir, approval), ({ files }) => files);
