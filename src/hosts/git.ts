import { execFileSync } from "node:child_process";

import { Effect, Layer, Schema } from "effect";

import {
  Snapshots,
  Revision,
  RepositoryPath,
  EntryIdentity,
  GitRef,
  PlanError,
  type Snapshot,
} from "../preview-plan/index.ts";

const isPath = Schema.is(RepositoryPath);
const isEntry = Schema.is(EntryIdentity);
const treeFailure = () => PlanError.make({ phase: "tree" });

// Synchronous, bounded Git calls keep process ownership inside the CLI.
function gitBytes(args: readonly string[], phase: PlanError["phase"]) {
  return Effect.try({
    try: () =>
      execFileSync(
        "git",
        ["--no-pager", "--no-replace-objects", "--no-lazy-fetch", ...args],
        {
          stdio: ["ignore", "pipe", "pipe"],
          timeout: 15000,
          maxBuffer: 16 * 1024 * 1024,
        },
      ),
    catch: () => PlanError.make({ phase }),
  });
}

function git(args: readonly string[], phase: PlanError["phase"]) {
  return gitBytes(args, phase).pipe(
    Effect.flatMap((bytes) =>
      Effect.try({
        try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
        catch: () => PlanError.make({ phase }),
      }),
    ),
  );
}

export function readAsset(entryIdentity: typeof EntryIdentity.Type) {
  return gitBytes(
    [
      "cat-file",
      "blob",
      entryIdentity.slice(entryIdentity.lastIndexOf(" ") + 1),
    ],
    "asset",
  );
}

const snapshot = Effect.fn("git.snapshot")(function* (
  ref: typeof GitRef.Type,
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
  const files = new Map<
    typeof RepositoryPath.Type,
    { entryIdentity: typeof EntryIdentity.Type; regular: boolean }
  >();
  const entries = listing.split("\0");
  if (entries.pop() !== "") return yield* treeFailure();
  for (const entry of entries) {
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    const metadata = entry.slice(0, tab);
    if (tab < 0 || !isPath(path) || files.has(path) || !isEntry(metadata))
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
    head: snapshot(GitRef.make("HEAD"), "head"),
    base: (ref) => snapshot(ref, "base"),
  }),
);
