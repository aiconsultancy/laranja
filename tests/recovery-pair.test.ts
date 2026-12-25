import { expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  renameSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema, type Brand } from "effect";

import { image, sha } from "../src/hosts/build.ts";
import {
  RecoveryApproval,
  checkRecoveryDirectory,
  planRecovery,
  verifyRecovery,
} from "../src/hosts/recovery-pair.ts";
import { CoordinatorManifest, SelfManifest } from "../src/hosts/self-build.ts";
import { Revision } from "../src/preview-plan/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type RecoveryContract = [
  Has<"RecoveryApproval", Parameters<typeof verifyRecovery>[1]>,
  Has<
    "ManifestDigest",
    Effect.Success<
      ReturnType<typeof planRecovery>
    >["plan"]["pilot"]["manifestDigest"]
  >,
];

const head = Revision.make("a".repeat(40));
const otherHead = Revision.make("b".repeat(40));
const fixture = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-recovery-"))),
  (root) => Effect.sync(() => rmSync(root, { recursive: true, force: true })),
);
const pilotManifest = Schema.fromJsonString(SelfManifest);
const coordinatorManifest = Schema.fromJsonString(CoordinatorManifest);

function archive(
  root: string,
  profile: "pilot" | "coordinator",
  options: {
    readonly arch?: typeof SelfManifest.Type.arch;
    readonly elfArch?: typeof SelfManifest.Type.arch;
    readonly head?: typeof Revision.Type;
    readonly worker?: Buffer;
  } = {},
) {
  const arch = options.arch ?? "arm64";
  const cli = Buffer.alloc(64);
  cli.writeUInt32BE(0x7f454c46);
  cli[4] = 2;
  cli[5] = 1;
  cli.writeUInt16LE((options.elfArch ?? arch) === "arm64" ? 183 : 62, 18);
  const worker = options.worker ?? Buffer.from(profile);
  const manifest = SelfManifest.make({
    head: options.head ?? head,
    arch,
    os: "linux",
    image,
    fingerprint: SelfManifest.fields.fingerprint.make(sha(profile)),
    moduleDigest: SelfManifest.fields.moduleDigest.make(sha(worker)),
    cliDigest: SelfManifest.fields.cliDigest.make(sha(cli)),
  });
  const manifestBytes = Buffer.from(
    profile === "pilot"
      ? Schema.encodeSync(pilotManifest)(manifest)
      : Schema.encodeSync(coordinatorManifest)({ ...manifest, profile }),
  );
  const dir = join(root, profile);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const manifestPath = join(dir, manifest.fingerprint + ".json"),
    workerPath = join(dir, manifest.moduleDigest + ".mjs"),
    cliPath = join(dir, manifest.cliDigest + ".cli");
  writeFileSync(manifestPath, manifestBytes, { mode: 0o600 });
  writeFileSync(workerPath, worker, { mode: 0o600 });
  writeFileSync(cliPath, cli, { mode: 0o700 });
  return {
    manifest,
    manifestBytes,
    manifestPath,
    worker,
    workerPath,
    cli,
    cliPath,
  };
}

test("records both exact archived pairs and independently verifies the approved pilot", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator");
      const prepare = planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      const { approval, plan } = yield* prepare;
      expect(yield* prepare).toEqual({ approval, plan });
      expect(sha(readFileSync(join(root, approval + ".json")))).toBe(approval);
      expect(yield* Schema.decodeEffect(RecoveryApproval)(approval)).toBe(
        approval,
      );
      expect(Schema.is(RecoveryApproval)("unapproved")).toBe(false);
      expect(sha(pilot.manifestBytes)).toBe(plan.pilot.manifestDigest);
      expect(sha(coordinator.manifestBytes)).toBe(
        plan.coordinator.manifestDigest,
      );
      expect(plan.pilot.manifest).toEqual(pilot.manifest);
      expect(plan.coordinator.manifest).toEqual({
        ...coordinator.manifest,
        profile: "coordinator",
      });
      expect(plan.pilot.worker.requiredBindings).toEqual({
        STORE: "r2_bucket",
        ACCESS_POLICY: "secret_text",
      });
      expect(plan.coordinator.worker.requiredBindings).toMatchObject({
        ENVIRONMENT: { className: "TrustedHost", sqlite: true },
        PROVIDER: "r2_bucket",
        STORE: "r2_bucket",
        CONTROL: "r2_bucket",
        INDEX: "d1",
        HANDOVER: "plain_text",
      });
      expect(plan.coordinator.worker.requiredBindings).not.toHaveProperty(
        "JWKS",
      );
      const restored = yield* verifyRecovery(root, approval);
      expect(restored.approval).toBe(approval);
      expect(restored.pilot).toEqual({
        ...plan.pilot,
        manifestPath: pilot.manifestPath,
        workerPath: pilot.workerPath,
        cliPath: pilot.cliPath,
      });
      expect(readFileSync(restored.pilot.workerPath).equals(pilot.worker)).toBe(
        true,
      );
      expect(readFileSync(restored.pilot.cliPath).equals(pilot.cli)).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("rejects the wrong approval, an incompatible binding contract and later archive changes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator");
      const { approval, plan } = yield* planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      const approvedBytes = readFileSync(join(root, approval + ".json"));
      const wrongApproval = RecoveryApproval.make(sha("different plan"));
      writeFileSync(join(root, wrongApproval + ".json"), approvedBytes);
      expect(
        (yield* Effect.flip(verifyRecovery(root, wrongApproval))).phase,
      ).toBe("update");

      const worker = plan.coordinator.worker;
      for (const mismatch of [
        { JWKS: "plain_text" },
        {
          ENVIRONMENT: {
            ...worker.requiredBindings.ENVIRONMENT,
            className: "EnvironmentHost",
          },
        },
        {
          PROVIDER: {
            type: "durable_object_namespace",
            className: "TrialProvider",
            sqlite: true,
          },
        },
      ]) {
        const differentBindings = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({
          ...plan,
          coordinator: {
            ...plan.coordinator,
            worker: {
              ...worker,
              requiredBindings: { ...worker.requiredBindings, ...mismatch },
            },
          },
        });
        const differentApproval = RecoveryApproval.make(sha(differentBindings));
        expect(differentApproval).not.toBe(approval);
        writeFileSync(
          join(root, differentApproval + ".json"),
          differentBindings,
        );
        expect(
          (yield* Effect.flip(verifyRecovery(root, differentApproval))).phase,
        ).toBe("update");
      }

      // The decoded manifest is identical, but the approved file bytes differ.
      writeFileSync(
        coordinator.manifestPath,
        coordinator.manifestBytes.toString() + "\n",
      );
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "update",
      );
      writeFileSync(coordinator.manifestPath, coordinator.manifestBytes);
      writeFileSync(coordinator.workerPath, "changed worker");
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "store",
      );
      writeFileSync(coordinator.workerPath, coordinator.worker);
      writeFileSync(pilot.cliPath, "changed cli");
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "store",
      );
    }).pipe(Effect.scoped),
  ));

test("refuses a missing or mislabelled profile and a pair for a different revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator", { head: otherHead });
      const prepare = planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      expect((yield* Effect.flip(prepare)).phase).toBe("store");
      archive(root, "coordinator");
      yield* prepare;
      const trial = { ...pilot.manifest, profile: "coordinator" } as const;
      writeFileSync(
        pilot.manifestPath,
        yield* Schema.encodeEffect(coordinatorManifest)(trial),
      );
      expect((yield* Effect.flip(prepare)).phase).toBe("store");
      writeFileSync(pilot.manifestPath, pilot.manifestBytes);
      rmSync(coordinator.cliPath);
      expect((yield* Effect.flip(prepare)).phase).toBe("store");
    }).pipe(Effect.scoped),
  ));

test("refuses different or falsely labelled Linux architectures and identical Worker bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator", { arch: "x64" });
      const prepare = planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      expect((yield* Effect.flip(prepare)).phase).toBe("update");
      archive(root, "coordinator", { elfArch: "x64" });
      expect((yield* Effect.flip(prepare)).phase).toBe("update");
      archive(root, "coordinator", { worker: pilot.worker });
      expect((yield* Effect.flip(prepare)).phase).toBe("update");
    }).pipe(Effect.scoped),
  ));

test("pilot-only recovery uses the approved pilot after the coordinator archive is removed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator");
      const { approval, plan } = yield* planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      rmSync(join(root, "coordinator"), { recursive: true });
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "store",
      );
      const recoverPilot = verifyRecovery(root, approval, "pilot-only");
      expect(yield* recoverPilot).toEqual({
        approval,
        pilotOnly: true,
        pilot: {
          ...plan.pilot,
          manifestPath: pilot.manifestPath,
          workerPath: pilot.workerPath,
          cliPath: pilot.cliPath,
        },
      });

      const incompatiblePlan = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({
        ...plan,
        coordinator: {
          ...plan.coordinator,
          manifest: { ...plan.coordinator.manifest, head: otherHead },
        },
      });
      const incompatibleApproval = RecoveryApproval.make(sha(incompatiblePlan));
      writeFileSync(
        join(root, incompatibleApproval + ".json"),
        incompatiblePlan,
      );
      expect(
        (yield* Effect.flip(
          verifyRecovery(root, incompatibleApproval, "pilot-only"),
        )).phase,
      ).toBe("update");

      writeFileSync(pilot.manifestPath, pilot.manifestBytes.toString() + "\n");
      expect((yield* Effect.flip(recoverPilot)).phase).toBe("update");
      writeFileSync(pilot.manifestPath, pilot.manifestBytes);
      writeFileSync(pilot.cliPath, "changed CLI");
      expect((yield* Effect.flip(recoverPilot)).phase).toBe("store");
    }).pipe(Effect.scoped),
  ));

test("requires private directories and refuses linked archive roots", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* fixture;
      const pilot = archive(root, "pilot");
      const coordinator = archive(root, "coordinator");
      const prepare = planRecovery(
        root,
        head,
        pilot.manifest.fingerprint,
        coordinator.manifest.fingerprint,
      );
      const { approval } = yield* prepare;
      chmodSync(root, 0o755);
      expect((yield* Effect.flip(checkRecoveryDirectory(root))).phase).toBe(
        "store",
      );
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "store",
      );
      chmodSync(root, 0o700);
      const pilotDir = join(root, "pilot");
      const moved = join(root, "moved");
      renameSync(pilotDir, moved);
      symlinkSync(moved, pilotDir);
      expect((yield* Effect.flip(prepare)).phase).toBe("store");
      expect((yield* Effect.flip(verifyRecovery(root, approval))).phase).toBe(
        "store",
      );
    }).pipe(Effect.scoped),
  ));
