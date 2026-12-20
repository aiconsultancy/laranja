import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { choice, expect, host, test } from "@anomaly/tear/mbt";
import { Schema } from "effect";

import { Plan } from "../src/preview-plan/index.ts";

const cli = fileURLToPath(new URL("../src/hosts/cli.ts", import.meta.url));
const env = {
  PATH: process.env["PATH"],
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_CONFIG_GLOBAL: "/dev/null",
  GIT_AUTHOR_DATE: "2026-01-01T00:00:00Z",
  GIT_COMMITTER_DATE: "2026-01-01T00:00:00Z",
};
function git(cwd: string, ...args: string[]) {
  return execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
}
function commit(cwd: string) {
  git(cwd, "add", "-A");
  git(
    cwd,
    "-c",
    "user.name=Test",
    "-c",
    "user.email=t@example.org",
    "commit",
    "--allow-empty",
    "-qm",
    "fixture",
  );
}

const paths = { site: "index.html", worker: "wrangler.toml", lock: "bun.lock" };
type Action = { op: keyof typeof paths };
const repo = host<string, Action, null, Plan | null>({
  open() {
    const cwd = mkdtempSync(join(tmpdir(), "plan-tear-"));
    try {
      git(cwd, "init", "-q", "-b", "main");
      commit(cwd);
      return cwd;
    } catch (cause) {
      rmSync(cwd, { recursive: true, force: true });
      throw cause;
    }
  },
  act(cwd, a) {
    const path = join(cwd, paths[a.op]);
    if (existsSync(path)) rmSync(path);
    else writeFileSync(path, "");
    commit(cwd);
    return null;
  },
  observe(cwd) {
    if (git(cwd, "rev-list", "--count", "HEAD") === "1") return null;
    const json = execFileSync(
      process.execPath,
      ["--no-env-file", cli, "plan", "--json", "--base", "HEAD~1"],
      { cwd, env, encoding: "utf8" },
    );
    return Schema.decodeSync(Schema.fromJsonString(Plan))(json);
  },
  close(cwd) {
    rmSync(cwd, { recursive: true, force: true });
  },
});

export default test<Action, undefined, { repo: typeof repo }>({
  id: "plan-marker-changes",
  maxSteps: 8,
  hosts: { repo },
  choices: () => [
    choice({ op: "site" }),
    choice({ op: "worker" }),
    choice({ op: "lock" }),
  ],
  act(w, a) {
    w.hosts.repo.send(a);
  },
  check(w) {
    const plan = w.snapshots.repo;
    if (!plan) return;
    // Every edit is a root marker or a documented workspace-wide input.
    expect(Number(plan.unmatched), "shared-or-root-input").toEqual(0);
    for (const service of plan.services)
      expect(
        service.action !== "unchanged",
        "root-edit-affects-service",
      ).toEqual(true);
  },
});
