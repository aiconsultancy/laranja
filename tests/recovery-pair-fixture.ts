import {
  copyFileSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";

import { Effect, Schema } from "effect";

import { image, sha } from "../src/hosts/build.ts";
import { planRecovery, verifyRecovery } from "../src/hosts/recovery-pair.ts";
import {
  CoordinatorManifest,
  SelfManifest,
  loadPair,
} from "../src/hosts/self-build.ts";
import { Revision } from "../src/preview-plan/index.ts";

const head = Revision.make("a".repeat(40));
const pilotManifest = Schema.fromJsonString(SelfManifest);
const coordinatorManifest = Schema.fromJsonString(CoordinatorManifest);

export function archive(
  root: string,
  profile: "pilot" | "coordinator",
  options: {
    readonly arch?: typeof SelfManifest.Type.arch;
    readonly elfArch?: typeof SelfManifest.Type.arch;
    readonly head?: typeof Revision.Type;
    readonly worker?: Buffer;
    readonly cli?: Buffer;
  } = {},
) {
  const arch = options.arch ?? "arm64";
  const cli = options.cli ?? Buffer.alloc(64);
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

export const platformArchive = Effect.fnUntraced(function* (
  integrated: string,
  pair: typeof SelfManifest.Type,
) {
  const directory = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "platform-recovery-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const pilot = join(directory, "pilot");
  mkdirSync(pilot, { mode: 0o700 });
  const other = archive(directory, "pilot", { head: pair.head });
  const { manifestPath, cliPath, workerPath } = yield* loadPair(
    integrated,
    pair.head,
    pair.fingerprint,
  );
  for (const path of [manifestPath, cliPath, workerPath])
    copyFileSync(path, join(pilot, basename(path)));
  const coordinator = archive(directory, "coordinator", { head: pair.head });
  const recovery = yield* planRecovery(
    directory,
    pair.head,
    pair.fingerprint,
    coordinator.manifest.fingerprint,
  );

  // Both archives are valid. Only the original has the stamped gateway.
  const alternate = yield* planRecovery(
    directory,
    pair.head,
    other.manifest.fingerprint,
    coordinator.manifest.fingerprint,
  );
  yield* verifyRecovery(directory, alternate.approval);
  return { directory, coordinator, recovery, alternate };
});
