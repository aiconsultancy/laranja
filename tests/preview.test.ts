import { expect, test } from "bun:test";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { get } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";

import { Effect, Schema, type Brand } from "effect";

import { PreviewReceipt, Proposal } from "../src/preview-plan/index.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Receipt = typeof PreviewReceipt.Type;
export type Contract = [
  Has<"ChangeId", Receipt["proposal"]["changeId"]>,
  Has<"ProposalVersion", Receipt["proposal"]["version"]>,
  Has<"ProposalOwner", Receipt["proposal"]["owner"]>,
  Has<"ProposalDigest", Receipt["proposalDigest"]>,
  Has<"ArtifactDigest", Receipt["artifactDigest"]>,
  Has<"PreviewUrl", Receipt["url"]>,
];

const proposal = resolve("examples/change.json");
const hash = (value: string) =>
  createHash("sha256").update(value).digest("hex");
test("a proposal needs a version, owner, outcome and review evidence", () => {
  const valid = Schema.decodeSync(Schema.fromJsonString(Proposal))(
    readFileSync(proposal, "utf8"),
  );
  for (const override of [
    { changeId: "../x" },
    { version: 0 },
    { version: 1.5 },
    { owner: " " },
    { outcome: "" },
    { examples: [] },
    { evidence: [""] },
  ])
    expect(Schema.is(Proposal)({ ...valid, ...override })).toBe(false);
});

function request(url: string, host?: string) {
  return new Promise<{ status: number | undefined; body: string }>(
    (accept, reject) => {
      get(url, { agent: false, headers: host ? { host } : {} }, (response) => {
        let body = "";
        response.setEncoding("utf8");
        response.on("data", (chunk) => {
          body += chunk;
        });
        response.on("error", reject);
        response.on("end", () => accept({ status: response.statusCode, body }));
      }).on("error", reject);
    },
  );
}

async function exercisePreview() {
  const cwd = mkdtempSync(join(tmpdir(), "laranja-site-"));
  const env = {
    PATH: process.env["PATH"],
    GIT_CONFIG_GLOBAL: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
  };
  const git = (...args: string[]) =>
    execFileSync("git", args, { cwd, env, encoding: "utf8" }).trim();
  const commit = () => {
    git("add", ".");
    git(
      "-c",
      "user.name=Example",
      "-c",
      "user.email=dev@example.org",
      "commit",
      "-qm",
      "test",
    );
    return git("rev-parse", "HEAD");
  };
  try {
    git("init", "-q");
    writeFileSync(join(cwd, "index.html"), "original");
    writeFileSync(join(cwd, "styles.css"), "body{}");
    writeFileSync(join(cwd, "private.txt"), "do not serve");
    const head = commit();
    writeFileSync(join(cwd, "index.html"), "later");
    const child = spawn(
      process.execPath,
      [
        "--no-env-file",
        resolve("src/hosts/cli.ts"),
        "preview",
        proposal,
        "--root",
        ".",
        "--json",
      ],
      { cwd, env, stdio: ["ignore", "pipe", "inherit"] },
    );
    const exit = once(child, "exit");
    const watchdog = setTimeout(() => child.kill("SIGKILL"), 6000);
    try {
      const lines = createInterface({ input: child.stdout });
      const line = await lines[Symbol.asyncIterator]().next();
      if (line.done) throw new Error("Missing preview receipt");
      const receipt = Schema.decodeSync(Schema.fromJsonString(PreviewReceipt))(
        line.value,
      );
      const { url } = receipt;
      expect(receipt).toMatchObject({
        head,
        root: ".",
        proposalDigest: hash(readFileSync(proposal, "utf8")),
        artifactDigest: hash(
          "index.html " +
            hash("original") +
            "\nstyles.css " +
            hash("body{}") +
            "\n",
        ),
        nextAction: "review-outcome",
      });
      expect(
        Schema.encodeSync(Schema.fromJsonString(PreviewReceipt))(receipt),
      ).toBe(line.value);
      for (const override of [
        { artifactDigest: "x" },
        { proposalDigest: "" },
        { url: "http://example.org" },
      ])
        expect(Schema.is(PreviewReceipt)({ ...receipt, ...override })).toBe(
          false,
        );
      expect(commit()).not.toBe(head);
      expect(await request(url)).toEqual({ status: 200, body: "original" });
      expect(await request(url + "styles.css")).toEqual({
        status: 200,
        body: "body{}",
      });
      expect((await request(url + "private.txt")).status).toBe(404);
      expect((await request(new URL(url).origin)).status).toBe(404);
      expect((await request(url, "example.org")).status).toBe(404);
      child.kill("SIGTERM");
      expect((await exit)[0]).toBe(0);
      await expect(request(url)).rejects.toThrow();
    } finally {
      clearTimeout(watchdog);
      if (child.exitCode === null && child.signalCode === null)
        child.kill("SIGKILL");
      await exit;
    }
  } finally {
    rmSync(cwd, { recursive: true, force: true });
  }
}

test(
  "a verified preview pins committed bytes, serves only its site and stops on SIGTERM",
  () => Effect.runPromise(Effect.promise(exercisePreview)),
  10000,
);

// A test runner or local HTTP listener would keep the event loop alive and hide this bug.
async function idlePreview() {
  const child = spawn(
    process.execPath,
    [
      "--no-env-file",
      "--eval",
      `
    import { Effect } from "effect";
    import { waitForStop } from "./src/hosts/preview.ts";
    const stopped = Effect.runPromise(waitForStop);
    console.log("ready");
    await stopped;
    console.log("cleanup");
  `,
    ],
    { stdio: ["ignore", "pipe", "pipe"] },
  );
  const exit = once(child, "exit");
  const watchdog = setTimeout(() => child.kill("SIGKILL"), 5000);
  try {
    const lines = createInterface({ input: child.stdout })[
      Symbol.asyncIterator
    ]();
    expect((await lines.next()).value).toBe("ready");
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(child.exitCode).toBeNull();
    child.kill("SIGTERM");
    expect((await lines.next()).value).toBe("cleanup");
    expect((await exit)[0]).toBe(0);
  } finally {
    clearTimeout(watchdog);
    if (child.exitCode === null && child.signalCode === null)
      child.kill("SIGKILL");
    await exit;
  }
}
test(
  "a hosted preview with no open sockets waits for a signal before cleanup",
  () => Effect.runPromise(Effect.promise(idlePreview)),
  8000,
);
