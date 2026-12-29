import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";

import { Schema } from "effect";

import { image, sha } from "../src/hosts/build.ts";
import { CoordinatorManifest, SelfManifest } from "../src/hosts/self-build.ts";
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
