import { expect, test } from "bun:test";
import { Buffer } from "node:buffer";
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

import { Effect, Schema, type Brand, type Redacted } from "effect";

import { exportGithubBundle } from "../src/hosts/artifacts-git.ts";
import { GithubConnectedBranch } from "../src/hosts/github-connection.ts";
import { GithubRepository } from "../src/hosts/github-repository.ts";
import { Revision } from "../src/preview-plan/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Credential<Value extends Redacted.Redacted<string>> = Value;
type Export = Parameters<typeof exportGithubBundle>[0];
export type GithubExportContract = [
  Has<"GithubRepository", Export["repository"]>,
  Has<"GithubConnectedBranch", Export["branch"]>,
  Has<"Revision", Export["base"]>,
  Has<"Revision", Export["head"]>,
  Credential<Export["token"]>,
];

const repository = GithubRepository.make("synthetic/review");
const branch = GithubConnectedBranch.make("contribution/review");
const remote = `https://github.com/${repository}.git`;
const token = "ghs_synthetic-installation-token";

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
  Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-github-export-"))),
  (root) => Effect.sync(() => rmSync(root, { force: true, recursive: true })),
);

function setup(root: string) {
  const checkout = join(root, "origin");
  git(root, "init", "-q", "--initial-branch=main", checkout);
  git(checkout, "config", "user.name", "Synthetic");
  git(checkout, "config", "user.email", "synthetic@example.org");
  const commit = (contents: string) => {
    writeFileSync(join(checkout, "example.txt"), contents);
    git(checkout, "add", "example.txt");
    git(checkout, "commit", "-qm", contents);
    return Revision.make(git(checkout, "rev-parse", "HEAD"));
  };
  const base = commit("base");
  git(checkout, "branch", branch);
  const defaultHead = commit("unrelated");
  git(checkout, "tag", branch);
  git(checkout, "switch", "-q", branch);
  const head = commit("selected");
  git(checkout, "switch", "-q", "main");

  const realGit = Bun.which("git");
  if (!realGit) throw new Error("Git is required for the GitHub fixture.");
  const wrapper = join(root, "git");
  const denied = join(root, "denied");
  const attempts = join(root, "attempts");
  // Substitute a local repository at the subprocess boundary after checking
  // the live Git command. This fixture never contacts GitHub.
  writeFileSync(
    wrapper,
    `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { appendFileSync, existsSync } from "node:fs";
const args = process.argv.slice(2);
const env = { ...process.env };
const remote = ${JSON.stringify(remote)};
const token = ${JSON.stringify(token)};
const credentials = Buffer.from("x-access-token:" + token).toString("base64");
if (env.FIXTURE_TOKEN || args.some((arg) => arg.includes(token) || arg.includes(credentials))) process.exit(60);
if (args.includes(remote)) {
  if (env.GIT_CONFIG_COUNT !== "1" ||
      env.GIT_CONFIG_KEY_0 !== "http." + remote + ".extraHeader" ||
      env.GIT_CONFIG_VALUE_0 !== "Authorization: Basic " + credentials ||
      env.GIT_ALLOW_PROTOCOL !== "https" ||
      env.GIT_TERMINAL_PROMPT !== "0" ||
      !process.cwd().endsWith("/repo.git") ||
      JSON.stringify(args.slice(4)) !== JSON.stringify([
        "-c", "http.followRedirects=false", "-c", "fetch.fsckObjects=true",
        "fetch", "--no-tags", "--no-recurse-submodules",
        "--no-auto-maintenance", "--", remote, ${JSON.stringify(`refs/heads/${branch}:refs/heads/main`)}
      ])) process.exit(61);
  appendFileSync(${JSON.stringify(attempts)}, "fetch\\n");
  if (existsSync(${JSON.stringify(denied)})) process.exit(1);
  delete env.GIT_CONFIG_COUNT;
  delete env.GIT_CONFIG_KEY_0;
  delete env.GIT_CONFIG_VALUE_0;
  env.GIT_ALLOW_PROTOCOL = "file";
} else if (env.GIT_CONFIG_COUNT || args.some((arg) => arg.includes("://"))) {
  process.exit(62);
}
const result = spawnSync(${JSON.stringify(realGit)}, args.map((arg) => arg === remote ? ${JSON.stringify(checkout)} : arg), {
  env, stdio: "inherit"
});
process.exit(result.status ?? 63);
`,
    { mode: 0o700 },
  );
  const path = [root, dirname(process.execPath), process.env["PATH"]].join(
    delimiter,
  );
  return { checkout, base, head, defaultHead, path, denied, attempts };
}

function runOffline(
  path: string,
  input: {
    readonly base: typeof Revision.Type;
    readonly head: typeof Revision.Type;
    readonly output: string;
    readonly repository?: string;
    readonly branch?: string;
    readonly token?: string;
  },
) {
  const result = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { Effect, Redacted } from "effect";
       import { ArtifactsGitTransport, exportGithubBundle } from "./src/hosts/artifacts-git.ts";
       const [repository, branch, base, head, output] = process.argv.slice(1);
       const operation = exportGithubBundle({
         repository, branch, base, head, output, token: Redacted.make(process.env.FIXTURE_TOKEN),
       }).pipe(
         Effect.provide(ArtifactsGitTransport.layer),
         Effect.match({ onFailure: (error) => ({ phase: error.phase }), onSuccess: (value) => value }),
       );
       console.log(JSON.stringify(await Effect.runPromise(operation)));`,
      input.repository ?? repository,
      input.branch ?? branch,
      input.base,
      input.head,
      input.output,
    ],
    {
      env: { PATH: path, FIXTURE_TOKEN: input.token ?? token },
      timeout: 10000,
    },
  );
  expect(result.stderr.toString()).toBe("");
  expect(result.exitCode).toBe(0);
  return Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(
    result.stdout.toString(),
  );
}

test("exports only the pinned GitHub branch and restores it offline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { checkout, base, head, path, attempts } = setup(root);
      const output = join(root, "candidate.bundle");
      expect(runOffline(path, { base, head, output })).toEqual({
        base,
        head,
        path: output,
      });
      expect(readFileSync(attempts, "utf8")).toBe("fetch\n");
      expect(statSync(output).mode & 0o777).toBe(0o600);
      const bytes = readFileSync(output);
      expect(bytes.includes(token)).toBe(false);
      expect(
        bytes.includes(
          Buffer.from(`x-access-token:${token}`).toString("base64"),
        ),
      ).toBe(false);
      rmSync(checkout, { recursive: true });
      const clone = join(root, "restored");
      git(root, "clone", "-q", output, clone);
      expect(git(clone, "rev-parse", "HEAD")).toBe(head);
      expect(git(clone, "rev-parse", "HEAD^")).toBe(base);
      expect(readFileSync(join(clone, "example.txt"), "utf8")).toBe("selected");
      expect(git(clone, "tag", "--list")).toBe("");
      expect(readdirSync(root).sort()).toEqual([
        "attempts",
        "candidate.bundle",
        "git",
        "restored",
      ]);
    }).pipe(Effect.scoped),
  ));

test("refuses a stale GitHub pin, an unrelated base and provider denial", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { base, head, defaultHead, path, denied, attempts } = setup(root);
      const output = join(root, "candidate.bundle");
      expect(runOffline(path, { base, head: base, output })).toEqual({
        phase: "head",
      });
      expect(runOffline(path, { base: defaultHead, head, output })).toEqual({
        phase: "base",
      });
      writeFileSync(denied, "");
      expect(runOffline(path, { base, head, output })).toEqual({
        phase: "fetch",
      });
      expect(readFileSync(attempts, "utf8")).toBe("fetch\n".repeat(3));
      expect(readdirSync(root).sort()).toEqual([
        "attempts",
        "denied",
        "git",
        "origin",
      ]);
    }).pipe(Effect.scoped),
  ));

test("refuses a similarly named tag at the pin after the GitHub branch is deleted", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { checkout, base, head, path, attempts } = setup(root);
      git(checkout, "tag", `refs/heads/${branch}`, head);
      git(checkout, "branch", "-D", branch);
      const output = join(root, "candidate.bundle");
      expect(runOffline(path, { base, head, output })).toEqual({
        phase: "fetch",
      });
      expect(readFileSync(attempts, "utf8")).toBe("fetch\n");
      expect(readdirSync(root).sort()).toEqual(["attempts", "git", "origin"]);
    }).pipe(Effect.scoped),
  ));

test("rejects untrusted URLs, refspecs and header values before the GitHub fetch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const root = yield* directory;
      const { base, head, path, attempts } = setup(root);
      const input = { base, head, output: join(root, "candidate.bundle") };
      for (const invalid of [
        { repository: "https://example.net/synthetic/review" },
        { branch: "contribution/*" },
        { branch: "contribution/review:refs/heads/main" },
        { token: "synthetic\r\nInjected: example" },
      ]) {
        expect(runOffline(path, { ...input, ...invalid })).toEqual({
          phase: "fetch",
        });
      }
      expect(existsSync(attempts)).toBe(false);
      expect(readdirSync(root).sort()).toEqual(["git", "origin"]);
    }).pipe(Effect.scoped),
  ));
