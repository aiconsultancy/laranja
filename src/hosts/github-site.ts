import { Context, DateTime, Effect, Layer, Option, Schema } from "effect";

import { Revision, ServiceRoot } from "../preview-plan/index.ts";
import { GithubBranchName, GithubRepository } from "./github-repository.ts";
import { apiUnavailable, SiteError } from "./github-site-error.ts";
import { GithubTransport, githubTransportLayer } from "./github-transport.ts";

export { GithubRepository, parseRepository } from "./github-repository.ts";
export { SiteError } from "./github-site-error.ts";
export { GithubTransport } from "./github-transport.ts";

const MAX_ASSETS = 2 * 1024 * 1024;
const MAX_TREE = 2 * 1024 * 1024;
const MAX_METADATA = 128 * 1024;
const MAX_DEPTH = 4;
const MAX_SNAPSHOTS = 4;
export const MAX_ROOT_LENGTH = 512;
export const ImportPreviewInput = Schema.Struct({
  repository: Schema.NonEmptyString.check(Schema.isMaxLength(160)).annotate({
    description: "Public GitHub owner/repository or GitHub repository URL.",
  }),
  root: Schema.optionalKey(
    Schema.NonEmptyString.check(Schema.isMaxLength(MAX_ROOT_LENGTH)).annotate({
      description: "Relative site folder. Omit for the repository root.",
    }),
  ),
});
const JSON_MEDIA = "application/vnd.github+json";
const RAW_MEDIA = "application/vnd.github.raw+json";
const invalidReply = () =>
  SiteError.make({ message: "GitHub returned an unexpected response." });
const unsupportedRoot = () =>
  SiteError.make({
    message: "Choose a folder containing a static index.html.",
  });
const tooLarge = () =>
  SiteError.make({
    message: "The preview files must be at most 2 MiB combined.",
  });

const Repository = Schema.Struct({
  private: Schema.Boolean,
  visibility: Schema.optionalKey(Schema.String),
  default_branch: GithubBranchName,
});
const Branch = Schema.Struct({
  name: GithubBranchName,
  commit: Schema.Struct({
    sha: Revision,
    commit: Schema.Struct({ tree: Schema.Struct({ sha: Revision }) }),
  }),
});
const TreeEntry = Schema.Struct({
  path: Schema.String,
  type: Schema.String,
  mode: Schema.String,
  sha: Revision,
  size: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
});
type TreeEntry = typeof TreeEntry.Type;
const Tree = Schema.Struct({
  sha: Revision,
  truncated: Schema.Boolean,
  tree: Schema.Array(TreeEntry),
});

type SiteSnapshot = {
  readonly html: Uint8Array;
  readonly css: Uint8Array | null;
};

const copySnapshot = (snapshot: SiteSnapshot): SiteSnapshot => ({
  html: snapshot.html.slice(),
  css: snapshot.css?.slice() ?? null,
});

export class GithubSnapshotCache extends Context.Service<
  GithubSnapshotCache,
  {
    readonly get: (key: string) => Effect.Effect<SiteSnapshot | undefined>;
    readonly set: (key: string, snapshot: SiteSnapshot) => Effect.Effect<void>;
  }
>()("laranja/hosts/GithubSnapshotCache") {
  static makeLayer() {
    const snapshots = new Map<string, SiteSnapshot>();
    return Layer.succeed(GithubSnapshotCache, {
      get: (key) =>
        Effect.sync(() => {
          const hit = snapshots.get(key);
          if (!hit) return;
          snapshots.delete(key);
          snapshots.set(key, hit);
          return copySnapshot(hit);
        }),
      set: (key, snapshot) =>
        Effect.sync(() => {
          snapshots.delete(key);
          snapshots.set(key, copySnapshot(snapshot));
          if (snapshots.size > MAX_SNAPSHOTS) {
            const oldest = snapshots.keys().next();
            if (!oldest.done) snapshots.delete(oldest.value);
          }
        }),
    });
  }
}

const readBody = Effect.fnUntraced(function* (
  reader: Pick<ReadableStreamDefaultReader<Uint8Array>, "read">,
  limit: number,
  overflow: () => SiteError,
) {
  let bytes = new Uint8Array(Math.min(limit, 4096));
  let length = 0;
  for (let reads = 0; reads < 8192; reads++) {
    const part = yield* Effect.tryPromise({
      try: () => reader.read(),
      catch: apiUnavailable,
    });
    if (part.done) return bytes.subarray(0, length);
    const next = length + part.value.byteLength;
    if (next > limit) return yield* overflow();
    if (next > bytes.byteLength) {
      const larger = new Uint8Array(
        Math.min(limit, Math.max(next, bytes.byteLength * 2)),
      );
      larger.set(bytes);
      bytes = larger;
    }
    bytes.set(part.value, length);
    length = next;
  }
  return yield* overflow();
});

function validRetryAfter(value: string) {
  if (/^[0-9]+$/.test(value)) return true;
  const date = DateTime.make(value);
  // A permissive date parser can silently accept a malformed HTTP date.
  return (
    Option.isSome(date) &&
    DateTime.toDateUtc(date.value).toUTCString() === value
  );
}

function statusError(response: Response, unavailable: string) {
  if (response.status === 200 && !response.redirected) return;
  if (response.redirected || (response.status >= 300 && response.status < 400))
    return SiteError.make({
      message: "GitHub redirected the request. Check the repository URL.",
    });
  if (response.status === 404 || response.status === 409)
    return SiteError.make({ message: unavailable });
  if (response.status === 429 || response.status === 403) {
    const retryAfter = response.headers.get("retry-after");
    const rateLimited =
      response.status === 429 ||
      response.headers.get("x-ratelimit-remaining") === "0" ||
      (retryAfter !== null && validRetryAfter(retryAfter));
    return SiteError.make({
      message: "GitHub denied or rate-limited the request. Try again later.",
      reason: rateLimited ? "github-rate-limit" : "github-refused",
    });
  }
  return apiUnavailable();
}

const getBytes = Effect.fnUntraced(function* (
  url: string,
  media: string,
  limit: number,
  unavailable: string,
  overflow: () => SiteError,
) {
  const transport = yield* GithubTransport;
  const request = new Request(url, {
    redirect: "manual",
    credentials: "omit",
    cache: "no-store",
    headers: { Accept: media },
  });
  return yield* Effect.acquireUseRelease(
    transport.get(request).pipe(
      Effect.map((response) => ({
        response,
        reader: response.body?.getReader(),
      })),
      Effect.interruptible,
    ),
    Effect.fnUntraced(function* ({ response, reader }) {
      const problem = statusError(response, unavailable);
      if (problem) return yield* problem;
      if (
        !response.headers.has("content-encoding") &&
        Number(response.headers.get("content-length")) > limit
      )
        return yield* overflow();
      if (!reader) return yield* invalidReply();
      return yield* readBody(reader, limit, overflow);
    }),
    ({ reader }) =>
      Effect.sync(() => {
        if (!reader) return;
        // A remote body cannot hold the timeout open while it cancels.
        void reader.cancel().catch(() => undefined);
        reader.releaseLock();
      }),
  );
});

const utf8 = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true }).decode(bytes);

const getJson = Effect.fnUntraced(function* <A>(
  schema: Schema.Decoder<A>,
  url: string,
  unavailable: string,
  limit = MAX_METADATA,
) {
  const bytes = yield* getBytes(url, JSON_MEDIA, limit, unavailable, () =>
    SiteError.make({
      message: "The GitHub repository metadata is too large for a preview.",
    }),
  );
  const json = yield* Effect.try({
    try: () => utf8(bytes),
    catch: invalidReply,
  });
  return yield* Schema.decodeEffect(Schema.fromJsonString(schema))(json).pipe(
    Effect.mapError(invalidReply),
  );
});

const treeAt = Effect.fnUntraced(function* (
  base: string,
  sha: typeof Revision.Type,
) {
  const tree = yield* getJson(
    Tree,
    base + "/git/trees/" + sha,
    "GitHub could not read the pinned repository tree.",
    MAX_TREE,
  );
  if (tree.sha !== sha) return yield* invalidReply();
  if (tree.truncated)
    return yield* SiteError.make({
      message: "The GitHub folder has too many entries for a preview.",
    });
  return tree.tree;
});

const regular = (entry: TreeEntry) =>
  entry.type === "blob" && (entry.mode === "100644" || entry.mode === "100755");

const readAsset = Effect.fnUntraced(function* (
  base: string,
  sha: typeof Revision.Type,
  expected: number,
  name: "index.html" | "styles.css",
) {
  const invalidAsset = () =>
    SiteError.make({ message: name + " must be a regular UTF-8 file." });
  if (!expected) return new Uint8Array(0);
  const bytes = yield* getBytes(
    base + "/git/blobs/" + sha,
    RAW_MEDIA,
    expected,
    "GitHub could not read the pinned " + name + ".",
    invalidAsset,
  );
  if (bytes.byteLength !== expected) return yield* invalidAsset();
  const content = yield* Effect.try({
    try: () => utf8(bytes),
    catch: invalidAsset,
  });
  if (content.includes("\0")) return yield* invalidAsset();
  if (content.startsWith("version https://git-lfs.github.com/spec/v1"))
    return yield* SiteError.make({
      message: "Commit " + name + " directly to Git to preview it.",
    });
  return bytes;
});

const siteEntries = Effect.fnUntraced(function* (
  base: string,
  tree: typeof Revision.Type,
  parts: readonly string[],
) {
  let entries = yield* treeAt(base, tree);
  for (const part of parts) {
    const folder = entries.find((entry) => entry.path === part);
    if (folder?.type !== "tree" || folder.mode !== "040000")
      return yield* unsupportedRoot();
    entries = yield* treeAt(base, folder.sha);
  }
  return entries;
});

const siteAssets = Effect.fnUntraced(function* (entries: readonly TreeEntry[]) {
  if (
    entries.some(
      (entry) =>
        regular(entry) &&
        [
          "package.json",
          "wrangler.toml",
          "wrangler.json",
          "wrangler.jsonc",
        ].includes(entry.path),
    )
  )
    return yield* unsupportedRoot();
  const page = entries.find((entry) => entry.path === "index.html");
  if (!page) return yield* unsupportedRoot();
  if (!regular(page) || !page.size)
    return yield* SiteError.make({
      message: "index.html must be a non-empty regular file.",
    });
  const style = entries.find((entry) => entry.path === "styles.css");
  if (style && (!regular(style) || style.size === undefined))
    return yield* SiteError.make({
      message: "styles.css must be a regular file.",
    });
  const css = style ? { sha: style.sha, size: style.size ?? 0 } : null;
  if (page.size + (css?.size ?? 0) > MAX_ASSETS) return yield* tooLarge();
  return { page: { sha: page.sha, size: page.size }, style: css };
});

export const githubRootParts = Effect.fn("github-site.root")(function* (
  root: typeof ServiceRoot.Type,
) {
  const parts = root === "." ? [] : root.split("/");
  if (root.length > MAX_ROOT_LENGTH || parts.length > MAX_DEPTH)
    return yield* SiteError.make({
      message:
        "Choose a site folder at most four directories deep with a path up to 512 characters.",
    });
  if (parts.some((part) => [".git", "dist", "node_modules"].includes(part)))
    return yield* unsupportedRoot();
  return parts;
});

export const readGithubSite = Effect.fn("github-site.fetch")(
  function* (
    repo: typeof GithubRepository.Type,
    root: typeof ServiceRoot.Type,
    requirePublicVisibility = false,
  ) {
    const parts = yield* githubRootParts(root);
    const repository = GithubRepository.make(repo.toLowerCase());
    const base = "https://api.github.com/repos/" + repository;
    const missing =
      "GitHub could not find a public repository at that address.";
    const metadata = yield* getJson(Repository, base, missing);
    const visibilityIsPublic =
      metadata.visibility === "public" ||
      (metadata.visibility === undefined && !requirePublicVisibility);
    if (metadata.private || !visibilityIsPublic)
      return yield* SiteError.make({ message: missing });
    const branch = yield* getJson(
      Branch,
      base + "/branches/" + encodeURIComponent(metadata.default_branch),
      "GitHub could not find a commit on the default branch.",
    );
    if (branch.name !== metadata.default_branch) return yield* invalidReply();

    const head = branch.commit.sha;
    const tree = branch.commit.commit.tree.sha;
    // Repository visibility and the branch are checked afresh even on a hit.
    const cache = Option.getOrUndefined(
      yield* Effect.serviceOption(GithubSnapshotCache),
    );
    const key = [repository, root, tree].join("\0");
    const hit = yield* cache?.get(key) ?? Effect.undefined;
    if (hit) return { head, ...hit };

    const entries = yield* siteEntries(base, tree, parts);
    const { page, style } = yield* siteAssets(entries);
    const html = yield* readAsset(base, page.sha, page.size, "index.html");
    const css = style
      ? yield* readAsset(base, style.sha, style.size, "styles.css")
      : null;
    if (cache) yield* cache.set(key, { html, css });
    return { head, html, css };
  },
  Effect.timeoutOrElse({
    duration: "15 seconds",
    orElse: () =>
      Effect.fail(
        SiteError.make({
          message: "GitHub took too long to respond. Try again.",
        }),
      ),
  }),
);

export const fetchSite = (
  repo: typeof GithubRepository.Type,
  root: typeof ServiceRoot.Type,
  token?: unknown,
) =>
  readGithubSite(repo, root, token !== undefined).pipe(
    Effect.provide(githubTransportLayer(token)),
  );

export function makeGithubSource(): typeof fetchSite {
  const cache = GithubSnapshotCache.makeLayer();
  return (repo, root, token) =>
    fetchSite(repo, root, token).pipe(Effect.provide(cache));
}
