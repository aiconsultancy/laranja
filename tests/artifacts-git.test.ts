import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

import { Deferred, Effect, Fiber, Redacted, Schema, type Brand } from "effect";

import {
  ArtifactsGitTransport,
  exportArtifactsBundle,
  pushArtifactsCandidate,
} from "../src/hosts/artifacts-git.ts";
import { ArtifactsRemote } from "../src/hosts/artifacts.ts";
import { Revision } from "../src/preview-plan/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Export = Parameters<typeof exportArtifactsBundle>[0];
type Push = Parameters<typeof pushArtifactsCandidate>[0];
export type ArtifactsGitContract = [
  Has<"ArtifactsRemote", Export["remote"]>,
  Has<"Revision", Export["head"]>,
  Has<"Revision", Export["base"]>,
  Has<"Revision", Push["expected"]>,
];

const token = "synthetic-repository-token?expires=1735689600";
const remote = ArtifactsRemote.make(
  `https://${"a".repeat(32)}.artifacts.cloudflare.net/git/synthetic/fork.git`,
);

function git(directory: string, ...args: string[]) {
  return execFileSync("git", args, {
    cwd: directory,
    env: {
      PATH: process.env["PATH"],
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
    },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const directory = Effect.acquireRelease(
  Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-artifacts-fixture-"))),
  (root) => Effect.sync(() => rmSync(root, { force: true, recursive: true })),
);

function repository(root: string) {
  const checkout = join(root, "checkout");
  git(root, "init", "-q", "--initial-branch=contribution", checkout);
  git(checkout, "config", "user.name", "Synthetic");
  git(checkout, "config", "user.email", "synthetic@example.org");
  const commit = (contents: string) => {
    writeFileSync(join(checkout, "example.txt"), contents);
    git(checkout, "add", "example.txt");
    git(checkout, "commit", "-qm", contents);
    return Revision.make(git(checkout, "rev-parse", "HEAD"));
  };
  return { checkout, base: commit("base"), head: commit("candidate"), commit };
}

// Invoke the actual transport in a fresh process. This Git shim accepts only
// the synthetic test host and delegates to a fixture repository on disk.
function offlineGit(root: string, origin: string) {
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("Git is required for the Artifacts fixture.");
  const wrapper = join(root, "git");
  writeFileSync(
    wrapper,
    `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
const args = process.argv.slice(2);
const local = ${JSON.stringify(origin)};
const remote = ${JSON.stringify(remote)};
const token = ${JSON.stringify(token)};
const env = { ...process.env };
if (env.FIXTURE_TOKEN) process.exit(60);
if (args.includes(remote)) {
  if (env.GIT_CONFIG_VALUE_0 !== "Authorization: Bearer " + token ||
      env.GIT_CONFIG_KEY_0 !== "http." + remote + ".extraHeader" ||
      env.GIT_ALLOW_PROTOCOL !== "https" ||
      !args.includes("http.followRedirects=false") ||
      args.some((arg) => arg.includes(token)) ||
      !process.cwd().endsWith("/repo.git") ||
      readFileSync("config", "utf8").includes("candidate-controlled") ||
      existsSync("objects/info/alternates")) process.exit(61);
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_KEY_0;
  delete env.GIT_CONFIG_VALUE_0;
  env.GIT_ALLOW_PROTOCOL = "file";
} else if (env.GIT_CONFIG_VALUE_0 || args.some((arg) => arg.includes(token) || arg.startsWith("https://"))) {
  process.exit(62);
}
const result = spawnSync(${JSON.stringify(realGit)}, args.map((arg) => arg === remote ? local : arg), {
  env, stdio: "inherit"
});
process.exit(result.status ?? 63);
`,
    { mode: 0o700 },
  );
  return [root, dirname(process.execPath), process.env["PATH"]].join(delimiter);
}

function runOffline(
  path: string,
  operation: "export" | "push",
  args: readonly string[],
) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { Effect, Redacted } from "effect";
       import { ArtifactsGitTransport, exportArtifactsBundle, pushArtifactsCandidate } from "./src/hosts/artifacts-git.ts";
       const [operation, remote, base, head, path, expected] = process.argv.slice(1);
       const input = { remote, token: Redacted.make(process.env.FIXTURE_TOKEN), base, head };
       const effect = operation === "push" ?
         pushArtifactsCandidate({ ...input, checkout: path, expected }) :
         exportArtifactsBundle({ ...input, output: path });
       const result = effect.pipe(
         Effect.provide(ArtifactsGitTransport.layer),
         Effect.match({ onFailure: (error) => ({ phase: error.phase }), onSuccess: (value) => value }),
       );
       console.log(JSON.stringify(await Effect.runPromise(result)));`,
      operation,
      remote,
      ...args,
    ],
    { env: { PATH: path, FIXTURE_TOKEN: token }, timeout: 10000 },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  return Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
    result.stdout.toString(),
  );
}

test("exports the exact candidate and restores its history in an offline clone", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { checkout, base, head } = repository(root);
      const output = join(root, "candidate.bundle");
      const path = offlineGit(root, checkout);
      expect(runOffline(path, "export", [base, head, output])).toEqual({
        base,
        head,
        path: output,
      });
      expect(statSync(output).mode & 0o777).toBe(0o600);
      rmSync(checkout, { force: true, recursive: true });
      const clone = join(root, "restored");
      git(root, "clone", "-q", output, clone);
      expect(git(clone, "rev-parse", "HEAD")).toBe(head);
      expect(git(clone, "rev-parse", "HEAD^")).toBe(base);
      expect(readFileSync(join(clone, "example.txt"), "utf8")).toBe(
        "candidate",
      );
      expect(readFileSync(output).includes(token)).toBe(false);
      expect(readdirSync(root).sort()).toEqual([
        "candidate.bundle",
        "git",
        "restored",
      ]);
    }).pipe(Effect.scoped),
  ));

test("rejects moved HEADs, unrelated bases and existing export files", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { checkout, base, head } = repository(root);
      const output = join(root, "candidate.bundle");
      const transport = ArtifactsGitTransport.of({
        fetchHead: (repo) =>
          Effect.sync(
            () =>
              void git(repo, "fetch", "-q", checkout, "HEAD:refs/heads/main"),
          ),
        fetchGithubBranch: () => Effect.die("Unexpected GitHub fetch"),
        pushHead: () => Effect.die("Unexpected push"),
      });
      const result = (
        pinnedBase: typeof Revision.Type,
        pinnedHead: typeof Revision.Type,
      ) =>
        exportArtifactsBundle({
          remote,
          token: Redacted.make(token),
          base: pinnedBase,
          head: pinnedHead,
          output,
        }).pipe(
          Effect.provideService(ArtifactsGitTransport, transport),
          Effect.flip,
        );
      expect(yield* result(base, base)).toMatchObject({ phase: "head" });
      expect(yield* result(Revision.make("0".repeat(40)), head)).toMatchObject({
        phase: "base",
      });
      expect(existsSync(output)).toBe(false);
      writeFileSync(output, "original");
      expect(yield* result(base, head)).toMatchObject({ phase: "publish" });
      expect(readFileSync(output, "utf8")).toBe("original");
      expect(readdirSync(root).sort()).toEqual([
        "candidate.bundle",
        "checkout",
      ]);
    }).pipe(Effect.scoped),
  ));

test("pushes the exact commit from clean staging and refuses stale or non-fast-forward updates", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { checkout, base, head, commit } = repository(root);
      const origin = join(root, "fork.git");
      git(root, "init", "-q", "--bare", "--initial-branch=main", origin);
      git(checkout, "push", "-q", origin, `${base}:refs/heads/main`);
      git(
        checkout,
        "config",
        "remote.private.url",
        "file:///candidate-controlled",
      );
      writeFileSync(join(checkout, "example.txt"), "uncommitted");
      const path = offlineGit(root, origin);
      expect(runOffline(path, "push", [base, head, checkout, base])).toEqual({
        base,
        head,
        expected: base,
      });
      expect(git(origin, "rev-parse", "HEAD")).toBe(head);
      expect(git(origin, "show", "HEAD:example.txt")).toBe("candidate");
      const next = commit("next candidate");
      expect(runOffline(path, "push", [base, next, checkout, base])).toEqual({
        phase: "push",
      });
      expect(runOffline(path, "push", [base, head, checkout, base])).toEqual({
        phase: "push",
      });
      expect(runOffline(path, "push", [base, base, checkout, head])).toEqual({
        phase: "push",
      });
      expect(git(origin, "rev-parse", "HEAD")).toBe(head);
    }).pipe(Effect.scoped),
  ));

test("rejects unsafe header values as a redacted Git failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const base = Revision.make("0".repeat(40));
      const failure = yield* exportArtifactsBundle({
        remote,
        token: Redacted.make("synthetic\r\nInjected: example"),
        base,
        head: base,
        output: join(root, "candidate.bundle"),
      }).pipe(Effect.provide(ArtifactsGitTransport.layer), Effect.flip);
      expect(failure).toMatchObject({ phase: "fetch" });
      expect(String(failure)).not.toContain("Injected");
      expect(readdirSync(root)).toEqual([]);
    }).pipe(Effect.scoped),
  ));

test("interruption removes the export staging repository", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const started = yield* Deferred.make<string>();
      const base = Revision.make("0".repeat(40));
      const transport = ArtifactsGitTransport.of({
        fetchHead: (repo) =>
          Deferred.succeed(started, repo).pipe(Effect.andThen(Effect.never)),
        fetchGithubBranch: () => Effect.die("Unexpected GitHub fetch"),
        pushHead: () => Effect.die("Unexpected push"),
      });
      const fiber = yield* exportArtifactsBundle({
        remote,
        token: Redacted.make(token),
        base,
        head: base,
        output: join(root, "candidate.bundle"),
      }).pipe(
        Effect.provideService(ArtifactsGitTransport, transport),
        Effect.forkChild,
      );
      expect(existsSync(yield* Deferred.await(started))).toBe(true);
      yield* Fiber.interrupt(fiber);
      expect(readdirSync(root)).toEqual([]);
    }).pipe(Effect.scoped),
  ));
