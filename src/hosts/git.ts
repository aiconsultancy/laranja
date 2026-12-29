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
import type { Branch } from "./platform-receipts.ts";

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
          env: {
            ...process.env,
            GIT_TERMINAL_PROMPT: "0",
            LARANJA_TOKEN: undefined,
            LARANJA_ACCESS_JWT: undefined,
            LARANJA_CLIENT_ID: undefined,
            LARANJA_CLIENT_SECRET: undefined,
            CLOUDFLARE_API_TOKEN: undefined,
          },
          timeout: phase === "remote" ? 60000 : 15000,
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

export const checkoutRoot = git(["rev-parse", "--show-toplevel"], "head").pipe(
  Effect.map((path) => path.slice(0, -1)),
);
const resolveCommit = Effect.fnUntraced(function* (
  ref: typeof GitRef.Type,
  phase: "head" | "base",
) {
  const resolved = yield* git(
    ["rev-parse", "--verify", "--end-of-options", ref + "^{commit}"],
    phase,
  );
  return yield* Schema.decodeEffect(Revision)(resolved.trim()).pipe(
    Effect.mapError(() => PlanError.make({ phase })),
  );
});
export const currentHead = resolveCommit(GitRef.make("HEAD"), "head");

const snapshot = Effect.fn("git.snapshot")(function* (
  ref: typeof GitRef.Type,
  phase: "head" | "base",
) {
  const revision = yield* resolveCommit(ref, phase);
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

export { Branch } from "./platform-receipts.ts";
const remoteError = () => PlanError.make({ phase: "remote" });
export const remoteTip = Effect.fn("git.remoteTip")(function* (
  branch: typeof Branch.Type,
) {
  const ref = "refs/heads/" + branch;
  const listing = yield* git(
    ["ls-remote", "--refs", "--heads", "origin", ref],
    "remote",
  );
  if (listing === "") return null;
  const matches = listing.split("\n").filter((row) => row.endsWith("\t" + ref));
  if (matches.length !== 1) return yield* remoteError();
  const oid = matches[0]?.slice(0, -ref.length - 1);
  return yield* Schema.decodeUnknownEffect(Revision)(oid).pipe(
    Effect.mapError(remoteError),
  );
});
export const remoteHead = Effect.fn("git.remoteHead")(function* (
  branch: typeof Branch.Type,
) {
  const tip = yield* remoteTip(branch);
  if (!tip) return yield* remoteError();
  return tip;
});
export const fetchRevision = Effect.fn("git.fetchRevision")(function* (
  revision: typeof Revision.Type,
) {
  yield* gitBytes(
    [
      "fetch",
      "--no-tags",
      "--no-recurse-submodules",
      "--no-write-fetch-head",
      "--no-auto-maintenance",
      "--refmap=",
      "origin",
      "+" + revision + ":refs/laranja/watch",
    ],
    "remote",
  );
  const result = yield* snapshot(GitRef.make(revision), "head");
  if (result.revision !== revision) return yield* remoteError();
  return result;
});
