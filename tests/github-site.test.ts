import { expect, test } from "bun:test";

import { type Brand, Effect, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  fetchSite,
  GithubRepository,
  GithubSnapshotCache,
  GithubTransport,
  parseRepository,
  readGithubSite,
  type SiteError,
} from "../src/hosts/github-site.ts";
import { Revision, ServiceRoot } from "../src/preview-plan/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type SiteContract = [
  Has<"GithubRepository", Parameters<typeof fetchSite>[0]>,
  Has<"ServiceRoot", Parameters<typeof fetchSite>[1]>,
  Has<"Revision", Effect.Success<ReturnType<typeof fetchSite>>["head"]>,
];
const base = "/repos/example/fixture";
const head = Revision.make("a".repeat(40));
const project = "b".repeat(40);
const folder = "c".repeat(40);
const page = "d".repeat(40);
const styles = "e".repeat(40);
const html = "<h1>Olá</h1>";
const css = "h1{color:orange}";
const encoder = new TextEncoder();
const repo = GithubRepository.make("example/fixture");
const branch = "release/site";
const getBranch = base + "/branches/release%2Fsite";
const gitTree = base + "/git/trees/";
const gitBlob = base + "/git/blobs/";

const metadata = () =>
  Response.json({
    private: false,
    default_branch: branch,
    url: "https://example.invalid/ignore-me",
  });
const branchReply = () =>
  Response.json({
    name: branch,
    commit: { sha: head, commit: { tree: { sha: project } } },
  });
const tree = (sha: string, entries: readonly unknown[], truncated = false) =>
  Response.json({ sha, tree: entries, truncated });
const asset = (path: string, sha: string, text: string) => ({
  path,
  type: "blob",
  mode: "100644",
  sha,
  size: encoder.encode(text).byteLength,
  url: "https://example.invalid/ignore-me",
});
const pageEntry = asset("index.html", page, html);
const cssEntry = asset("styles.css", styles, css);

type Reply = () => Response;
function fixture(
  replies: Readonly<Record<string, Reply>> = {},
  repository = repo,
) {
  const calls: string[] = [];
  const repositoryPath = "/repos/" + repository.toLowerCase();
  const routes = {
    [repositoryPath]: metadata,
    [repositoryPath + "/branches/release%2Fsite"]: branchReply,
    [repositoryPath + "/git/trees/" + project]: () =>
      tree(project, [pageEntry]),
    [repositoryPath + "/git/blobs/" + page]: () => new Response(html),
    ...replies,
  };
  return {
    calls,
    run: (
      root = ".",
      cache?: ReturnType<typeof GithubSnapshotCache.makeLayer>,
      requirePublicVisibility = false,
    ) => {
      const read = readGithubSite(
        repository,
        ServiceRoot.make(root),
        requirePublicVisibility,
      ).pipe(
        Effect.provideService(GithubTransport, {
          get: (request) =>
            Effect.sync(() => {
              const url = new URL(request.url);
              expect(url.origin).toBe("https://api.github.com");
              expect(url.search).toBe("");
              expect(request.method).toBe("GET");
              expect(request.redirect).toBe("manual");
              expect(request.cache).toBe("no-store");
              expect(request.headers.has("authorization")).toBe(false);
              expect(request.headers.has("cookie")).toBe(false);
              expect(request.headers.get("Accept")).toBe(
                url.pathname.startsWith(repositoryPath + "/git/blobs/")
                  ? "application/vnd.github.raw+json"
                  : "application/vnd.github+json",
              );
              calls.push(url.pathname);
              const reply = routes[url.pathname];
              if (reply === undefined)
                throw new Error("Unexpected request " + url.pathname);
              return reply();
            }),
        }),
      );
      return cache ? read.pipe(Effect.provide(cache)) : read;
    },
  };
}
const failure = <A>(effect: Effect.Effect<A, SiteError>) =>
  effect.pipe(Effect.flip, Effect.runPromise);

test("repository input brands and round-trips canonical owner and name", () => {
  expect(parseRepository(" https://GitHub.com/Demo-Org/Example.site/ ")).toBe(
    GithubRepository.make("demo-org/example.site"),
  );
  expect(parseRepository("demo-org/Example.site")).toBe(
    GithubRepository.make("demo-org/example.site"),
  );
  expect(Schema.encodeSync(GithubRepository)(repo)).toBe("example/fixture");
  for (const input of [
    "https://github.com.evil.example/demo/site",
    "https://github.com@evil.example/demo/site",
    "https://a@github.com/demo/site",
    "https://github.com:443/demo/site",
    "https://github.com/demo/site?branch=one",
    "https://github.com/demo/site#main",
    "https://github.com/demo/site/tree/main",
    "http://github.com/demo/site",
    "demo/..",
    "demo/Kelvin",
    "demo/%2E%2E",
    "demo--org/site",
    "demo\\site",
    "demo/site\nmore",
    "demo/" + "a".repeat(101),
  ])
    expect(parseRepository(input)).toBeUndefined();
});

test("resolves one default-branch head and traverses a nested static root by object IDs", async () => {
  const github = fixture({
    [gitTree + project]: () =>
      tree(project, [
        { path: "demo", mode: "040000", type: "tree", sha: folder },
        asset("package.json", styles, "{}"),
      ]),
    [gitTree + folder]: () =>
      tree(folder, [pageEntry, cssEntry, asset("script.js", head, "alert(1)")]),
    [gitBlob + styles]: () => new Response(css),
  });
  const result = await Effect.runPromise(github.run("demo"));
  expect(result).toEqual({
    head,
    html: encoder.encode(html),
    css: encoder.encode(css),
  });
  expect(github.calls).toEqual([
    base,
    getBranch,
    gitTree + project,
    gitTree + folder,
    gitBlob + page,
    gitBlob + styles,
  ]);
});

test("a missing optional stylesheet needs no request", async () => {
  const github = fixture();
  expect(await Effect.runPromise(github.run())).toEqual({
    head,
    html: encoder.encode(html),
    css: null,
  });
  expect(github.calls).toHaveLength(4);
});

test("repeat imports read live metadata and branch while reusing independent asset bytes", async () => {
  const cache = GithubSnapshotCache.makeLayer();
  let currentHead = head;
  const nextHead = Revision.make("f".repeat(40));
  const github = fixture({
    [getBranch]: () =>
      Response.json({
        name: branch,
        commit: { sha: currentHead, commit: { tree: { sha: project } } },
      }),
    [gitTree + project]: () => tree(project, [pageEntry, cssEntry]),
    [gitBlob + styles]: () => new Response(css),
  });

  const initial = await Effect.runPromise(github.run(".", cache));
  expect(initial.head).toBe(head);
  initial.html.fill(0);
  initial.css?.fill(0);

  currentHead = nextHead;
  const current = await Effect.runPromise(github.run(".", cache));
  expect(current).toEqual({
    head: nextHead,
    html: encoder.encode(html),
    css: encoder.encode(css),
  });
  current.html.fill(0);
  current.css?.fill(0);
  expect(await Effect.runPromise(github.run(".", cache))).toEqual({
    head: nextHead,
    html: encoder.encode(html),
    css: encoder.encode(css),
  });
  expect(github.calls).toEqual([
    base,
    getBranch,
    gitTree + project,
    gitBlob + page,
    gitBlob + styles,
    base,
    getBranch,
    base,
    getBranch,
  ]);
});

test("selection changes and cache instances take independent paths", async () => {
  const cache = GithubSnapshotCache.makeLayer();
  const nested = fixture({
    [gitTree + project]: () =>
      tree(project, [
        pageEntry,
        { path: "site", type: "tree", mode: "040000", sha: folder },
      ]),
    [gitTree + folder]: () => tree(folder, [pageEntry]),
  });
  const otherRepo = fixture({}, GithubRepository.make("example/other"));
  const sameRepo = fixture({}, GithubRepository.make("Example/Fixture"));

  await Effect.runPromise(nested.run(".", cache));
  await Effect.runPromise(nested.run("site", cache));
  expect(nested.calls.slice(4)).toEqual([
    base,
    getBranch,
    gitTree + project,
    gitTree + folder,
    gitBlob + page,
  ]);
  await Effect.runPromise(sameRepo.run(".", cache));
  expect(sameRepo.calls).toEqual([base, getBranch]);
  await Effect.runPromise(otherRepo.run(".", cache));
  expect(otherRepo.calls).toHaveLength(4);

  const otherCache = GithubSnapshotCache.makeLayer();
  await Effect.runPromise(nested.run(".", otherCache));
  expect(nested.calls.slice(-4)).toEqual([
    base,
    getBranch,
    gitTree + project,
    gitBlob + page,
  ]);
});

test("a new tree reloads the snapshot and only four successful snapshots are retained", async () => {
  const cache = GithubSnapshotCache.makeLayer();
  const firstTree = Revision.make("1".repeat(40));
  const secondTree = Revision.make("2".repeat(40));
  const trees = [
    firstTree,
    secondTree,
    ...["3", "4", "5"].map((value) => Revision.make(value.repeat(40))),
  ];
  let currentTree = firstTree;
  const github = fixture({
    [getBranch]: () =>
      Response.json({
        name: branch,
        commit: { sha: head, commit: { tree: { sha: currentTree } } },
      }),
    ...Object.fromEntries(
      trees.map((sha) => [gitTree + sha, () => tree(sha, [pageEntry])]),
    ),
  });
  for (const sha of trees) {
    currentTree = sha;
    await Effect.runPromise(github.run(".", cache));
    expect(github.calls.slice(-4)).toEqual([
      base,
      getBranch,
      gitTree + sha,
      gitBlob + page,
    ]);
  }
  currentTree = secondTree;
  await Effect.runPromise(github.run(".", cache));
  expect(github.calls).toHaveLength(22);
  currentTree = firstTree;
  await Effect.runPromise(github.run(".", cache));
  expect(github.calls).toHaveLength(26);
});

test("invalid assets are read again and a warm snapshot cannot bypass visibility or branch failures", async () => {
  const cache = GithubSnapshotCache.makeLayer();
  let repositoryReply = metadata;
  let refReply = branchReply;
  let file = "invalid";
  const github = fixture({
    [base]: () => repositoryReply(),
    [getBranch]: () => refReply(),
    [gitBlob + page]: () => new Response(file),
  });

  expect((await failure(github.run(".", cache))).message).toMatch(/index.html/);
  file = html;
  await Effect.runPromise(github.run(".", cache));
  expect(github.calls).toHaveLength(8);

  repositoryReply = () =>
    Response.json({
      private: false,
      visibility: "internal",
      default_branch: branch,
    });
  expect((await failure(github.run(".", cache))).message).toMatch(
    /public repository/,
  );
  expect(github.calls).toHaveLength(9);

  repositoryReply = metadata;
  refReply = () => new Response(null, { status: 429 });
  expect((await failure(github.run(".", cache))).reason).toBe(
    "github-rate-limit",
  );
  expect(github.calls).toHaveLength(11);
});

test("authenticated reads require explicit public visibility before resolving the branch", async () => {
  const cache = GithubSnapshotCache.makeLayer();
  const unspecified = fixture();
  expect((await failure(unspecified.run(".", cache, true))).message).toMatch(
    /public repository/,
  );
  expect(unspecified.calls).toEqual([base]);

  const explicit = fixture({
    [base]: () =>
      Response.json({
        private: false,
        visibility: "public",
        default_branch: branch,
      }),
  });
  expect((await Effect.runPromise(explicit.run(".", cache, true))).head).toBe(
    head,
  );
  expect(explicit.calls).toHaveLength(4);
});

test("fails safely on repository redirects, missing repos and rate limits", async () => {
  for (const [status, message] of [
    [301, /redirected/],
    [404, /public repository/],
    [403, /rate-limited/],
    [429, /rate-limited/],
  ] as const) {
    const github = fixture({
      [base]: () =>
        new Response("Untrusted diagnostic", {
          status,
          headers: { Location: "https://example.invalid/" },
        }),
    });
    expect((await failure(github.run())).message).toMatch(message);
    expect(github.calls).toEqual([base]);
  }
  expect(
    (
      await failure(
        fixture({
          [base]: () =>
            Response.json({ private: true, default_branch: branch }),
        }).run(),
      )
    ).message,
  ).toMatch(/public repository/);
});

test("classifies only HTTP rate-limit signals and does not retry or use the upstream body", async () => {
  for (const [status, headers, reason] of [
    [429, {}, "github-rate-limit"],
    [403, { "X-RateLimit-Remaining": "0" }, "github-rate-limit"],
    [403, { "Retry-After": "30" }, "github-rate-limit"],
    [403, { "Retry-After": "0" }, "github-rate-limit"],
    [
      403,
      { "Retry-After": "Mon, 14 Dec 2026 10:00:00 GMT" },
      "github-rate-limit",
    ],
    [403, {}, "github-refused"],
    [403, { "X-RateLimit-Remaining": "6" }, "github-refused"],
    [403, { "Retry-After": "soon" }, "github-refused"],
    [403, { "Retry-After": "Invalid Date" }, "github-refused"],
    [403, { "Retry-After": "-30" }, "github-refused"],
    [403, { "Retry-After": "30, 60" }, "github-refused"],
    [403, { "Retry-After": "Thu, 31 Apr 2026 10:00:00 GMT" }, "github-refused"],
    [404, { "X-RateLimit-Remaining": "0", "Retry-After": "30" }, undefined],
  ] as const) {
    const github = fixture({
      [base]: () =>
        new Response("Untrusted rate-limit message", { status, headers }),
    });
    const error = await failure(github.run());
    expect(error.reason).toBe(reason);
    expect(error.message).not.toContain("Untrusted");
    expect(github.calls).toEqual([base]);
  }
});

test("rejects unsupported and truncated tree inputs before fetching files", async () => {
  for (const [entries, message] of [
    [[{ ...pageEntry, mode: "120000" }], /regular file/],
    [[pageEntry, { ...cssEntry, mode: "120000" }], /styles.css/],
    [[pageEntry, { ...cssEntry, size: 2 * 1024 * 1024 }], /2 MiB/],
    [[pageEntry, asset("wrangler.toml", styles, "")], /static index.html/],
    [[], /static index.html/],
  ] as const) {
    const github = fixture({
      [gitTree + project]: () => tree(project, entries),
    });
    expect((await failure(github.run())).message).toMatch(message);
    expect(github.calls).toEqual([base, getBranch, gitTree + project]);
  }
  expect(
    (
      await failure(
        fixture({
          [gitTree + project]: () => tree(project, [pageEntry], true),
        }).run(),
      )
    ).message,
  ).toMatch(/too many entries/);
  const github = fixture();
  expect(
    (await failure(github.run("one/two/three/four/five"))).message,
  ).toMatch(/four directories deep/);
  expect(github.calls).toEqual([]);
});

test("refuses a response for a different branch or Git tree", async () => {
  const wrongBranch = fixture({
    [getBranch]: () =>
      Response.json({
        name: "different",
        commit: { sha: head, commit: { tree: { sha: project } } },
      }),
  });
  expect((await failure(wrongBranch.run())).message).toMatch(
    /unexpected response/,
  );
  expect(wrongBranch.calls).toEqual([base, getBranch]);

  const wrongTree = fixture({
    [gitTree + project]: () => tree(folder, [pageEntry]),
  });
  expect((await failure(wrongTree.run())).message).toMatch(
    /unexpected response/,
  );
  expect(wrongTree.calls).toEqual([base, getBranch, gitTree + project]);
});

test("checks streamed size and UTF-8 even when GitHub supplied bounded metadata", async () => {
  let cancelled = false;
  const oversized = fixture({
    [gitBlob + page]: () =>
      new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(pageEntry.size + 1));
          },
          cancel() {
            cancelled = true;
          },
        }),
      ),
  });
  expect((await failure(oversized.run())).message).toMatch(/index.html/);
  expect(cancelled).toBe(true);
  const invalid = new Uint8Array(pageEntry.size).fill(0xff);
  expect(
    (
      await failure(
        fixture({
          [gitBlob + page]: () => new Response(invalid),
        }).run(),
      )
    ).message,
  ).toMatch(/UTF-8/);
});

test("times out and cancels an unresponsive body", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let cancelled = false;
      const github = fixture({
        [base]: () =>
          new Response(
            new ReadableStream({
              cancel() {
                cancelled = true;
              },
            }),
          ),
      });
      const result = yield* github.run().pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("15 seconds");
      const error = yield* Fiber.join(result);
      expect(error.message).toMatch(/too long/);
      expect(cancelled).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  ));
