import { expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, dirname, join } from "node:path";

const grantId = "a".repeat(16);

function prepare(root: string) {
  const checkout = join(root, "checkout");
  const bin = join(root, "bin");
  mkdirSync(checkout);
  mkdirSync(bin);
  const realGit = Bun.which("git");
  if (!realGit) throw new Error("Git is required for the signal fixture.");
  const git = (...args: string[]) =>
    execFileSync(realGit, args, {
      cwd: checkout,
      env: {
        PATH: process.env["PATH"],
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
      },
      encoding: "utf8",
    }).trim();
  git("init", "-q", "--initial-branch=main", "--template=");
  git("config", "user.name", "Synthetic");
  git("config", "user.email", "synthetic@example.org");
  git("commit", "-qm", "base", "--allow-empty");
  const base = git("rev-parse", "HEAD");
  git("commit", "-qm", "candidate", "--allow-empty");
  const head = git("rev-parse", "HEAD");
  const started = join(root, "push-started");
  writeFileSync(
    join(bin, "git"),
    `#!/usr/bin/env bun
import { spawnSync } from "node:child_process";
import { renameSync, writeFileSync } from "node:fs";
const args = process.argv.slice(2);
if (args.includes("push")) {
  if (process.env.GIT_CONFIG_VALUE_0 !== "Authorization: Bearer synthetic-push-token") process.exit(61);
  const ready = ${JSON.stringify(started)};
  writeFileSync(ready + ".tmp", String(process.pid));
  renameSync(ready + ".tmp", ready);
  setInterval(() => {}, 120000);
} else {
  if (process.env.GIT_CONFIG_VALUE_0 || args.some((arg) => arg.startsWith("https://"))) process.exit(62);
  process.exit(spawnSync(${JSON.stringify(realGit)}, args, { stdio: "inherit" }).status ?? 63);
}
`,
    { mode: 0o700 },
  );
  return { checkout, bin, base, head, started };
}

function startCommand(
  root: string,
  fixture: ReturnType<typeof prepare>,
  revocation: "succeeds" | "fails",
) {
  const revoking = join(root, "revoking");
  const revoked = join(root, "revoked");
  const path = [
    fixture.bin,
    dirname(process.execPath),
    process.env["PATH"],
  ].join(delimiter);
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      "-e",
      `import { readFileSync, writeFileSync } from "node:fs";
import { Console, Effect, Layer, Redacted, Schema } from ${JSON.stringify(import.meta.resolve("effect"))};
import { ArtifactsGitTransport } from ${JSON.stringify(import.meta.resolve("../src/hosts/artifacts-git.ts"))};
import { ArtifactsClient, ArtifactsError, ArtifactsRepository } from ${JSON.stringify(import.meta.resolve("../src/hosts/artifacts.ts"))};
import { withChangeSignals } from ${JSON.stringify(import.meta.resolve("../src/hosts/change-signals.ts"))};
import { applyNative, NativePlan, openNative } from ${JSON.stringify(import.meta.resolve("../src/hosts/change.ts"))};
import { ProposalRevision } from ${JSON.stringify(import.meta.resolve("../src/preview-plan/index.ts"))};
const [base, head, started, revoking, revoked, revocation] = process.argv.slice(1);
const proposal = Schema.decodeSync(ProposalRevision)({
  proposal: {
    changeId: "test-signals", version: 1, owner: "owner", intent: "Test push interruption",
    outcome: "The push stops and the grant is revoked", constraints: [],
    examples: ["Interrupt a push"], evidence: ["The repository grant is revoked"],
  },
  proposalDigest: "a".repeat(64),
});
const plan = Schema.decodeSync(NativePlan)({
  scope: { organizationId: "studio", projectId: "welcome" }, repository: "base-repo", base,
  candidates: [{ candidateId: "first", contributor: "contributor", specification: "First result", root: "." }],
});
const repo = (name) => Schema.decodeSync(ArtifactsRepository)({
  id: name, name, remote: "https://" + "0".repeat(32) + ".artifacts.cloudflare.net/git/test/" + name + ".git",
});
const client = Layer.succeed(ArtifactsClient, {
  describe: (name) => Effect.succeed(repo(name)),
  fork: (_origin, name) => Effect.succeed(repo(name)),
  head: () => Effect.succeed(base),
  token: (_repository, scope) => scope === "write" ? Effect.succeed({
    id: ${JSON.stringify(grantId)}, plaintext: Redacted.make("synthetic-push-token"), expiresAt: "2099-01-01T00:00:00Z",
  }) : Effect.die("Expected a write grant"),
  revoke: (id) => Effect.gen(function* () {
    const pid = Number(readFileSync(started, "utf8"));
    let active = true;
    try { process.kill(pid, 0); } catch { active = false; }
    if (active) return yield* Effect.die("Git was still running when revocation started");
    writeFileSync(revoking, "pending");
    yield* Effect.sleep("250 millis");
    if (revocation === "fails") return yield* ArtifactsError.make({
      operation: "revoke", message: "synthetic private provider detail", status: 503,
    });
    writeFileSync(revoked, id);
  }),
});
const command = openNative(proposal, plan).pipe(
  Effect.flatMap((workspace) => applyNative(workspace, ["submit", "first", head])),
  Effect.provide(Layer.merge(client, ArtifactsGitTransport.layer)),
  Effect.as(0),
  Effect.catchTag("PlanError", (error) => Console.error(
    error.phase === "grant" ? "Token revocation unconfirmed. Verify repository tokens in Artifacts before continuing." : error.phase,
  ).pipe(Effect.as(1))),
);
process.exitCode = await withChangeSignals(command, (program, signal) => Effect.runPromiseExit(program, { signal }));`,
      fixture.base,
      fixture.head,
      fixture.started,
      revoking,
      revoked,
      revocation,
    ],
    {
      cwd: fixture.checkout,
      env: { PATH: path },
      stdout: "ignore",
      stderr: "pipe",
    },
  );
  return { child, revoking, revoked };
}

async function waitForFile(
  path: string,
  child: ReturnType<typeof startCommand>["child"],
) {
  const deadline = Date.now() + 4000;
  while (
    !existsSync(path) &&
    child.exitCode === null &&
    Date.now() < deadline
  ) {
    await Bun.sleep(10);
  }
  if (!existsSync(path)) {
    const detail =
      child.exitCode === null
        ? "command is still running"
        : await new Response(child.stderr).text();
    throw new Error("Signal fixture did not reach " + path + ". " + detail);
  }
}

test.each([
  ["SIGINT", 130, "succeeds"],
  ["SIGTERM", 143, "succeeds"],
  ["SIGINT", 1, "fails"],
  ["SIGTERM", 1, "fails"],
] as const)(
  "%s stops detached Git and exits %i when grant revocation %s",
  async (signal, code, revocation) => {
    const root = mkdtempSync(join(tmpdir(), "laranja-change-signal-"));
    try {
      const fixture = prepare(root);
      const { child, revoking, revoked } = startCommand(
        root,
        fixture,
        revocation,
      );
      let groupStopped = false;
      try {
        await waitForFile(fixture.started, child);
        child.kill(signal);
        await waitForFile(revoking, child);
        groupStopped = true;
        child.kill(signal === "SIGINT" ? "SIGTERM" : "SIGINT");
        if (revocation === "succeeds") {
          await waitForFile(revoked, child);
          expect(await child.exited).toBe(code);
          expect(await new Response(child.stderr).text()).toMatch(
            /^Opening first in laranja-[a-f0-9]+\nCreated laranja-[a-f0-9]+ \(laranja-[a-f0-9]+\)\n$/u,
          );
          expect(readFileSync(revoked, "utf8")).toBe(grantId);
        } else {
          const deadline = Date.now() + 4000;
          while (child.exitCode === null && Date.now() < deadline) {
            await Bun.sleep(10);
          }
          if (child.exitCode === null) {
            throw new Error(
              "Signal fixture did not exit after failed revocation.",
            );
          }
          const outcome = {
            code: await child.exited,
            stderr: await new Response(child.stderr).text(),
          };
          expect(outcome.stderr).toContain(grantId);
          expect(outcome.code).toBe(code);
          expect(outcome.stderr).toMatch(/revocation unconfirmed/iu);
          expect(outcome.stderr).not.toContain("PlanError");
          expect(outcome.stderr).not.toMatch(/^\s+at /mu);
          expect(outcome.stderr).not.toContain(
            "synthetic private provider detail",
          );
          expect(outcome.stderr).not.toContain("synthetic-push-token");
          expect(existsSync(revoked)).toBe(false);
        }
      } finally {
        if (child.exitCode === null) child.kill("SIGKILL");
        await child.exited;
        if (!groupStopped && existsSync(fixture.started)) {
          const gitPid = Number(readFileSync(fixture.started, "utf8"));
          try {
            process.kill(-gitPid, "SIGKILL");
          } catch {
            /* The group already exited. */
          }
        }
      }
    } finally {
      rmSync(root, { force: true, recursive: true });
    }
  },
  12000,
);
