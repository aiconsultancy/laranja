import { execFileSync } from "node:child_process";
import { existsSync, lstatSync } from "node:fs";
import { userInfo } from "node:os";
import { join } from "node:path";

import { Context, Effect, Layer, Schema } from "effect";

import {
  Build,
  PlanError,
  Revision,
  Snapshots,
  RepositoryPath,
  type Snapshot,
} from "../preview-plan/index.ts";
import {
  dockerEnvironment,
  image,
  noProxy,
  publish,
  read,
  sha,
  withBuildLock,
} from "./build.ts";
import { readAsset } from "./git.ts";
import { CliDigest } from "./runner.ts";

export const dependencyPins = [
  [
    "bun.lock",
    "0078d14837111207236e03b036783607bb6a85e7044999013e60bf1ca5177cc3",
  ],
  [
    "package.json",
    "700a9014196d116ea3a4031b00757c216cd124f09dc800bd2aaf75cea003aab1",
  ],
  [
    "bunfig.toml",
    "1e927264933483f597deca611761faa22e0165a51a04c972a157820837e43b63",
  ],
] as const;
const coordinatorPins = [
  [
    "engineering/coordinator/package.json",
    "97abef6d71fc5c37d8966ef57fc887dc4eb9d391271da35c1ae1ccc619a51c93",
  ],
  [
    "engineering/coordinator/bun.lock",
    "6373ed3540a5aaabef42741287575c74f0de34752baf9f901a0c737edfa26038",
  ],
  [
    "engineering/coordinator/patches/domain-beta-88.patch",
    "c1720e922b30a830e84cde154ebb3b1080a9421810bef1cf1812674a9c4e092f",
  ],
] as const;
const coordinatorRoot = "engineering/coordinator";
const coordinatorEntry = coordinatorRoot + "/trusted.ts";
const coordinatorSources = [
  "authority.ts",
  "delivery.ts",
  "desired.ts",
  "environment.ts",
  "handover.ts",
  "history.ts",
  "identity.ts",
  "journal.ts",
  "migration.ts",
  "permissions.ts",
  "projection.ts",
  "proof.ts",
  "provider.ts",
  "reconcile.ts",
  "snapshot.ts",
  "trusted.ts",
  "view.ts",
  "tsconfig.json",
  "worker.ts",
].map((name) => RepositoryPath.make(coordinatorRoot + "/" + name));
const cliLimit = 128 * 1024 * 1024;
const workerLimit = 4 * 1024 * 1024;
const Arch = Schema.Literals(["arm64", "x64"]);
type Arch = typeof Arch.Type;
const failed = () => PlanError.make({ phase: "self" });
const corrupt = () => PlanError.make({ phase: "store" });
const manifestFields = {
  head: Revision,
  fingerprint: Build.fields.fingerprint,
  moduleDigest: Build.fields.moduleDigest,
  cliDigest: CliDigest,
  arch: Arch,
  os: Schema.Literal("linux"),
  image: Schema.Literal(image),
};
export const SelfManifest = Schema.Struct({
  ...manifestFields,
  profile: Schema.optionalKey(Schema.Never),
});
export const CoordinatorManifest = Schema.Struct({
  ...manifestFields,
  profile: Schema.Literal("coordinator"),
});
export const SelfReceipt = Schema.Struct({
  ...manifestFields,
  profile: Schema.optionalKey(CoordinatorManifest.fields.profile),
  reused: Schema.Boolean,
  workerPath: Schema.String,
  cliPath: Schema.String,
  manifestPath: Schema.String,
});
const codec = Schema.fromJsonString(SelfManifest);
const coordinatorCodec = Schema.fromJsonString(CoordinatorManifest);
type Profile = typeof CoordinatorManifest.Type.profile;
interface Inputs {
  readonly dependencies: string;
  readonly source: string;
  readonly profile?: Profile;
}
interface Pair {
  readonly worker: Buffer;
  readonly cli: Buffer;
}
export class SelfBuilder extends Context.Service<
  SelfBuilder,
  {
    readonly compile: (
      inputs: Inputs,
      arch: Arch,
    ) => Effect.Effect<Pair, PlanError>;
  }
>()("laranja/hosts/SelfBuilder") {}

// Only reviewed dependency bytes enter the networked stage. Revisions with
// new dependencies require a new trusted builder before they can be built.
const pinnedDependencies = Effect.fnUntraced(function* (
  files: Snapshot["files"],
  coordinator: boolean,
) {
  const pins = coordinator
    ? [...dependencyPins, ...coordinatorPins]
    : dependencyPins;
  let dependencies = coordinator
    ? `mkdir -p ${coordinatorRoot}/patches\nRUN `
    : "";
  for (const [name, expected] of pins) {
    const file = files.get(RepositoryPath.make(name));
    if (!file?.regular) return yield* PlanError.make({ phase: "dependencies" });
    const bytes = yield* readAsset(file.entryIdentity);
    if (sha(bytes) !== expected)
      return yield* PlanError.make({ phase: "dependencies" });
    dependencies +=
      "printf %s " +
      bytes.toString("base64") +
      " | base64 -d > " +
      name +
      (coordinator ? "\nRUN " : " && ");
  }
  return dependencies;
});

export const selfInputs = Effect.fn("self.inputs")(function* (
  head: typeof Revision.Type,
  profile?: Profile,
) {
  const snapshot = yield* (yield* Snapshots).head;
  if (snapshot.revision !== head)
    return yield* PlanError.make({ phase: "candidate" });
  const coordinator = profile === "coordinator";
  const dependencies = yield* pinnedDependencies(snapshot.files, coordinator);
  if (coordinator && !snapshot.files.has(RepositoryPath.make(coordinatorEntry)))
    return yield* failed();
  const allowed = coordinator ? coordinatorSources : [];
  let source = "";
  for (const [path, file] of snapshot.files) {
    const trialSource = allowed.includes(path);
    if (!trialSource && path !== "tsconfig.json" && !path.startsWith("src/"))
      continue;
    if (
      !file.regular ||
      (!trialSource &&
        !/^(?:tsconfig\.json|src\/(?:[a-z0-9-]+\/)+(?:[a-z0-9-]+\.ts|tsconfig\.json))$/.test(
          path,
        ))
    )
      return yield* failed();
    const bytes = yield* readAsset(file.entryIdentity);
    source += path + " " + bytes.toString("base64") + "\n";
    if (source.length > 4 * 1024 * 1024) return yield* failed();
  }
  return { source, dependencies, ...(profile ? { profile } : {}) };
});
// Bump for Dockerfile or isolation changes outside the hashed commands.
const recipeVersion = "linux-pair-v2";
const coordinatorRecipeVersion = "linux-coordinator-pair-v1";
const install = "bun install --frozen-lockfile --ignore-scripts";
const restore = `set -eu
cd /tmp
ln -s /work/node_modules node_modules
cp /work/package.json .`;
const unpackSource = `while read -r name data; do
 mkdir -p "$(dirname "$name")"
 printf %s "$data" | base64 -d > "$name"
done`;
const compileCli = `bun compile --no-macros --no-compile-autoload-dotenv --no-compile-autoload-bunfig --tsconfig-override=src/hosts/tsconfig.json src/hosts/cli.ts --outfile=laranja >&2
echo "$(wc -c <gateway.mjs) $(wc -c <laranja)"
cat gateway.mjs laranja`;
const script = `${restore}
${unpackSource}
bun build --no-macros src/hosts/gateway.ts --target browser --external 'node:*' --minify --outfile gateway.mjs >&2
${compileCli}`;
const coordinatorScript = `${restore}
mkdir -p ${coordinatorRoot}
ln -s /work/${coordinatorRoot}/node_modules ${coordinatorRoot}/node_modules
cp /work/${coordinatorRoot}/package.json ${coordinatorRoot}/package.json
${unpackSource}
bun build --no-macros ${coordinatorEntry} --target browser --external 'node:*' --external 'cloudflare:*' --minify --outfile gateway.mjs --metafile=worker.json >&2
bun -e '
import { isBuiltin } from "node:module";
const { outputs } = await Bun.file("worker.json").json();
const [worker, extra] = Object.values(outputs);
const cloudflare = ["cloudflare:workers", "cloudflare:sockets", "cloudflare:email", "cloudflare:workflows"];
if (!worker || extra || worker.entryPoint !== "${coordinatorEntry}" ||
    worker.exports.sort().join(",") !== "TrialProvider,TrustedHost" ||
    worker.imports.some(({ external, path }) => !external ||
      !(path.startsWith("node:") && isBuiltin(path)) && !cloudflare.includes(path))) {
  console.error("Unexpected coordinator Worker module structure");
  process.exit(1);
}'
${compileCli}`;

function dockerfile({ dependencies, profile }: Inputs) {
  const root = `FROM ${image}\nWORKDIR /work\nRUN ${dependencies}${install}\n`;
  return profile === "coordinator"
    ? `${root}WORKDIR /work/${coordinatorRoot}\nRUN cp /work/bunfig.toml . && ${install}\nWORKDIR /work\n`
    : root;
}

export function isLinuxCli(cli: Buffer, arch: Arch) {
  return (
    cli.length >= 64 &&
    cli.readUInt32BE(0) === 0x7f454c46 &&
    cli[4] === 2 &&
    cli[5] === 1 &&
    cli.readUInt16LE(18) === (arch === "arm64" ? 183 : 62)
  );
}

export function unpack(bytes: Buffer, arch: Arch): Pair | undefined {
  const offset = bytes.indexOf(10) + 1;
  if (!offset || offset > 32) return;
  const header = /^(\d+) (\d+)$/.exec(bytes.toString("utf8", 0, offset - 1));
  if (!header) return;
  const size = Number(header[1]),
    length = Number(header[2]);
  if (
    !size ||
    size > workerLimit ||
    length < 64 ||
    length > cliLimit ||
    offset + size + length !== bytes.length
  )
    return;
  const cli = bytes.subarray(offset + size);
  if (!isLinuxCli(cli, arch)) return;
  return { worker: bytes.subarray(offset, offset + size), cli };
}
export const selfDocker = Layer.effect(
  SelfBuilder,
  Effect.gen(function* () {
    const env = yield* dockerEnvironment;
    return SelfBuilder.of({
      compile: (inputs, arch) =>
        Effect.try({
          try: () => {
            const platform = "linux/" + (arch === "x64" ? "amd64" : "arm64");
            const docker = (args: string[], input: string | Buffer) =>
              execFileSync("docker", args, {
                env,
                timeout: 180000,
                killSignal: "SIGKILL",
                maxBuffer: cliLimit + workerLimit + 32,
                stdio: ["pipe", "pipe", "pipe"],
                input,
              });
            const id = docker(
              ["build", "--platform", platform, "--quiet", "-"],
              dockerfile(inputs),
            )
              .toString()
              .trim();
            if (!/^sha256:[a-f0-9]{64}$/.test(id)) throw failed();
            const run = [
              "run",
              "--rm",
              "--platform",
              platform,
              "--pull=never",
              "--network=none",
              ...noProxy,
              "--read-only",
              "--cap-drop=ALL",
              "--security-opt=no-new-privileges",
              "--pids-limit=96",
              "--memory=1g",
              "--cpus=2",
              "--user=1000:1000",
              "--tmpfs=/tmp:rw,nosuid,nodev,size=512m",
              "-i",
              "--entrypoint=/usr/bin/timeout",
              id,
              "--kill-after=3",
              "90",
              "/bin/sh",
              "-c",
            ];
            const command =
              inputs.profile === "coordinator" ? coordinatorScript : script;
            const pair = unpack(docker([...run, command], inputs.source), arch);
            if (!pair) throw failed();
            return pair;
          },
          catch: failed,
        }),
    });
  }),
);

type Fingerprint = typeof SelfManifest.Type.fingerprint;
type Manifest = typeof SelfManifest.Type | typeof CoordinatorManifest.Type;
interface SavedPair<M extends Manifest> extends Pair {
  readonly manifest: M;
  readonly manifestBytes: Buffer;
  readonly workerPath: string;
  readonly cliPath: string;
  readonly manifestPath: string;
}
function decodePair<M extends Manifest>(
  dir: string,
  head: typeof Revision.Type,
  fingerprint: Fingerprint,
  schema: Schema.Codec<M, string>,
): Effect.Effect<SavedPair<M>, PlanError> {
  return Effect.gen(function* () {
    const index = join(dir, fingerprint + ".json");
    const manifestBytes = yield* Effect.try({
      try: () => read(index),
      catch: corrupt,
    });
    if (!manifestBytes) return yield* corrupt();
    const saved = yield* Schema.decodeEffect(schema)(manifestBytes.toString(), {
      onExcessProperty: "error",
    }).pipe(Effect.mapError(corrupt));
    if (saved.head !== head || saved.fingerprint !== fingerprint)
      return yield* corrupt();
    const workerPath = join(dir, saved.moduleDigest + ".mjs"),
      cliPath = join(dir, saved.cliDigest + ".cli");
    return yield* Effect.try({
      try: () => {
        const worker = read(workerPath),
          cli = read(cliPath, cliLimit);
        if (
          !worker ||
          !cli ||
          !(lstatSync(cliPath).mode & 0o100) ||
          sha(worker) !== saved.moduleDigest ||
          sha(cli) !== saved.cliDigest
        )
          throw corrupt();
        return {
          manifest: saved,
          manifestBytes,
          worker,
          cli,
          workerPath,
          cliPath,
          manifestPath: index,
        };
      },
      catch: corrupt,
    });
  }).pipe(Effect.withSpan("self.load"));
}
export function loadPair(
  dir: string,
  head: typeof Revision.Type,
  fingerprint: Fingerprint,
  profile: Profile,
): Effect.Effect<SavedPair<typeof CoordinatorManifest.Type>, PlanError>;
export function loadPair(
  dir: string,
  head: typeof Revision.Type,
  fingerprint: Fingerprint,
): Effect.Effect<SavedPair<typeof SelfManifest.Type>, PlanError>;
export function loadPair(
  dir: string,
  head: typeof Revision.Type,
  fingerprint: Fingerprint,
  profile?: Profile,
) {
  return profile === "coordinator"
    ? decodePair(dir, head, fingerprint, coordinatorCodec)
    : decodePair(dir, head, fingerprint, codec);
}
export const selfDirectory = Effect.try({
  try: () => join(userInfo().homedir, ".laranja-self-v1"),
  catch: corrupt,
});
export const buildPair = Effect.fn("self.build")(function* (
  dir: string,
  head: typeof Revision.Type,
  arch: Arch,
  inputs: Inputs,
) {
  const builder = yield* SelfBuilder;
  const coordinator = inputs.profile === "coordinator";
  const fingerprint = Build.fields.fingerprint.make(
    sha(
      (coordinator
        ? [
            head,
            arch,
            coordinatorRecipeVersion,
            dockerfile(inputs),
            coordinatorScript,
            inputs.source,
          ]
        : [
            head,
            arch,
            image,
            recipeVersion,
            inputs.dependencies,
            install,
            script,
            inputs.source,
          ]
      ).join("\0"),
    ),
  );
  const index = join(dir, fingerprint + ".json");
  return yield* withBuildLock(
    dir,
    index,
    Effect.gen(function* () {
      const reused = yield* Effect.try({
        try: () => existsSync(index),
        catch: corrupt,
      });
      if (!reused) {
        const { worker, cli } = yield* builder.compile(inputs, arch);
        const manifest: typeof SelfManifest.Type = {
          fingerprint,
          head,
          arch,
          os: "linux",
          image,
          moduleDigest: Build.fields.moduleDigest.make(sha(worker)),
          cliDigest: SelfManifest.fields.cliDigest.make(sha(cli)),
        };
        const line = yield* (
          coordinator
            ? Schema.encodeEffect(coordinatorCodec)({
                ...manifest,
                profile: "coordinator",
              })
            : Schema.encodeEffect(codec)(manifest)
        ).pipe(Effect.mapError(corrupt));
        yield* Effect.try({
          try: () => {
            publish(join(dir, manifest.moduleDigest + ".mjs"), worker);
            publish(join(dir, manifest.cliDigest + ".cli"), cli, 0o500);
            publish(index, Buffer.from(line));
          },
          catch: corrupt,
        });
      }
      const { manifest, workerPath, cliPath, manifestPath } = yield* coordinator
        ? loadPair(dir, head, fingerprint, "coordinator")
        : loadPair(dir, head, fingerprint);
      if (manifest.arch !== arch) return yield* corrupt();
      return { ...manifest, reused, workerPath, cliPath, manifestPath };
    }),
  );
});
export const selfBuild = Effect.fn("self.command")(function* (
  args: readonly string[],
) {
  const head = Schema.decodeUnknownOption(Revision)(args[1]);
  if (args.length !== (args[2] === "--json" ? 3 : 2) || head._tag === "None")
    return yield* PlanError.make({ phase: "arguments" });
  const arch = yield* Schema.decodeUnknownEffect(Arch)(process.arch).pipe(
    Effect.mapError(failed),
  );
  const dir = yield* selfDirectory;
  const inputs = yield* selfInputs(head.value);
  return yield* buildPair(dir, head.value, arch, inputs);
});
