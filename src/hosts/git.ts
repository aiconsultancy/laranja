import { execFileSync } from "node:child_process";

import { Effect, Layer, Schema } from "effect";

import {
  Snapshots,
  Revision,
  PlanError,
  type Snapshot,
} from "../preview-plan/index.ts";

const treeFailure = () => PlanError.make({ phase: "tree" });

// Synchronous, bounded Git calls keep process ownership inside the CLI.
function git(args: readonly string[], phase: PlanError["phase"]) {
  return Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true }).decode(
        execFileSync(
          "git",
          ["--no-pager", "--no-replace-objects", "--no-lazy-fetch", ...args],
          {
            stdio: ["ignore", "pipe", "pipe"],
            timeout: 15000,
            maxBuffer: 16 * 1024 * 1024,
          },
        ),
      ),
    catch: () => PlanError.make({ phase }),
  });
}

function validPath(path: string) {
  return (
    !path.includes("\\") &&
    !/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(path) &&
    path.split("/").every((p) => p && p !== "." && p !== "..")
  );
}

const snapshot = Effect.fn("git.snapshot")(function* (
  ref: string,
  phase: "head" | "base",
) {
  const resolved = yield* git(
    ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
    phase,
  );
  const revision = yield* Schema.decodeEffect(Revision)(resolved.trim()).pipe(
    Effect.mapError(() => PlanError.make({ phase })),
  );
  const listing = yield* git(
    ["ls-tree", "--full-tree", "-rz", revision],
    "tree",
  );
  const files = new Map<string, { entryIdentity: string; regular: boolean }>();
  const entries = listing.split("\0");
  if (entries.pop() !== "") return yield* treeFailure();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const metadata = entry.slice(0, tab);
    if (
      tab < 0 ||
      !validPath(path) ||
      files.has(path) ||
      !/^(?:100644 blob|100755 blob|120000 blob|160000 commit) (?:[a-f0-9]{40}|[a-f0-9]{64})$/.test(
        metadata,
      )
    )
      return yield* treeFailure();
    files.set(path, {
      entryIdentity: metadata,
      regular: metadata.startsWith("100"),
    });
  }
  return { revision, files } satisfies Snapshot;
});

export const localGit = Layer.succeed(
  Snapshots,
  Snapshots.of({
    head: snapshot("HEAD", "head"),
    base: (ref) => snapshot(ref, "base"),
  }),
);
