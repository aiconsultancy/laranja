import { test, expect } from "bun:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { resolve, join } from "node:path";

import { Schema, type Brand } from "effect";

import { Branch } from "../src/hosts/git.ts";
import { Submission } from "../src/hosts/release.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
export type Contract = [
  Has<"WatchedBranch", typeof Branch.Type>,
  Has<"SubmissionDigest", typeof Submission.Type>,
];
test("watch accepts a single named branch and a canonical submission digest", () => {
  for (const bad of [
    "",
    "--upload-pack",
    "a..b",
    "main:other",
    "*",
    "/tmp/x",
    "x//y",
    "x.lock",
    "a/../b",
    "x~1",
    "x@{0}",
  ])
    expect(Schema.is(Branch)(bad)).toBe(false);
  expect(Schema.encodeSync(Branch)(Branch.make("changes/42"))).toBe(
    "changes/42",
  );
  expect(Schema.encodeSync(Submission)(Submission.make("a".repeat(64)))).toBe(
    "a".repeat(64),
  );
  expect(Schema.is(Submission)("a")).toBe(false);
});
test("watch pins the exact remote tip and never falls back to local HEAD or updates the checkout", () => {
  const dir = mkdtempSync(join(tmpdir(), "laranja-watch-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const once = (branch: string, ...flags: string[]) => {
    const r = spawnSync(
      process.execPath,
      [
        resolve("src/hosts/cli.ts"),
        "watch",
        resolve("examples/change.json"),
        "--root",
        ".",
        "--branch",
        branch,
        "--once",
        ...flags,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 10000,
        env: {
          PATH: process.env["PATH"],
          LARANJA_ORIGIN: "https://site.invalid",
        },
      },
    );
    expect(r.status).toBe(1);
    expect(r.stdout).toBe("");
    return r.stderr;
  };
  try {
    git("init", "-q", "-b", "main");
    git("init", "-q", "--bare", "origin.git");
    git("remote", "add", "origin", join(dir, "origin.git"));
    writeFileSync(join(dir, "index.html"), "committed");
    git("add", "index.html");
    git(
      "-c",
      "user.name=Sample",
      "-c",
      "user.email=sample@example.org",
      "commit",
      "-qm",
      "site",
    );
    const expected = git("rev-parse", "HEAD");
    git("push", "origin", "HEAD:refs/heads/changes/42");
    git("rm", "index.html");
    git(
      "-c",
      "user.name=Sample",
      "-c",
      "user.email=sample@example.org",
      "commit",
      "-qm",
      "removed",
    );
    git("push", "origin", "HEAD:refs/heads/another/refs/heads/changes/42");
    const before = git("rev-parse", "HEAD");
    expect(once("changes/42")).toContain("Access denied");
    expect(git("rev-parse", "refs/laranja/watch")).toBe(expected);
    git("push", "origin", "HEAD:refs/heads/another/refs/heads/missing");
    expect(once("missing")).toContain("remote branch");
    expect(once("changes/42", "--once")).toContain("Usage:");
    expect(git("rev-parse", "HEAD")).toBe(before);
    expect(git("status", "--short")).toBe("?? origin.git/");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);

test("check-preview compares pinned Git bytes before contacting the gateway", () => {
  const dir = mkdtempSync(join(tmpdir(), "laranja-compare-"));
  const git = (...args: string[]) =>
    execFileSync("git", args, {
      cwd: dir,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Sample",
      "-c",
      "user.email=sample@example.org",
      "commit",
      "-qm",
      "test",
    );
    return git("rev-parse", "HEAD");
  };
  const check = (revision: string, candidate: string, ...flags: string[]) => {
    const run = spawnSync(
      process.execPath,
      [
        resolve("src/hosts/cli.ts"),
        "check-preview",
        resolve("examples/change.json"),
        "--root",
        ".",
        "--key",
        "c".repeat(32),
        "--preview-head",
        revision,
        "--candidate-head",
        candidate,
        ...flags,
      ],
      {
        cwd: dir,
        encoding: "utf8",
        timeout: 10000,
        env: {
          PATH: process.env["PATH"],
          LARANJA_ORIGIN: "https://site.invalid",
        },
      },
    );
    expect(run.status).toBe(1);
    expect(run.stdout).toBe("");
    return run.stderr;
  };
  try {
    git("init", "-q", "-b", "main");
    const page = join(dir, "index.html");
    writeFileSync(page, "original");
    const reviewed = commit();
    expect(check(reviewed.slice(0, 7), reviewed)).toContain("Usage:");
    expect(check(reviewed, reviewed, "--extra")).toContain("Usage:");
    writeFileSync(join(dir, "README.md"), "docs");
    const docs = commit();
    expect(check(reviewed, reviewed)).toContain("Candidate revision");
    expect(check(reviewed, docs.slice(0, 7))).toContain("Usage:");
    writeFileSync(page, "local");
    expect(check(reviewed, docs, "--json")).toContain("Access denied");
    const changed = commit();
    writeFileSync(page, "original");
    expect(check(reviewed, changed)).toContain("Preview inputs differ");
    expect(check(changed, changed)).toContain("Access denied");
    expect(
      check(changed, changed, "--register-generation", "0", "--json"),
    ).toContain("Access denied");
    expect(check(changed, changed, "--register-generation", "-1")).toContain(
      "Usage:",
    );
    expect(git("rev-parse", "HEAD")).toBe(changed);
    writeFileSync(join(dir, "styles.css"), "body{}");
    const styled = commit();
    expect(check(reviewed, styled)).toContain("Preview inputs differ");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}, 20000);
