import { Buffer } from "node:buffer";
import { spawn } from "node:child_process";
import { chmod, link, mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";

import { Context, Effect, Layer, Redacted, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import { ArtifactsRemote } from "./artifacts.ts";
import { GithubConnectedBranch } from "./github-connection.ts";
import { GithubRepository } from "./github-repository.ts";

export class ArtifactsGitError extends Schema.TaggedError<ArtifactsGitError>()(
  "ArtifactsGitError",
  {
    phase: Schema.Literals([
      "stage",
      "fetch",
      "head",
      "base",
      "bundle",
      "publish",
      "push",
      "cleanup",
    ]),
  },
) {}

const bundleRef = "refs/heads/main";
const fetchOptions = [
  "-c",
  "fetch.fsckObjects=true",
  "fetch",
  "--no-tags",
  "--no-recurse-submodules",
  "--no-auto-maintenance",
];

type RemoteAccess = {
  readonly remote: ArtifactsRemote;
  readonly token: Redacted.Redacted<string>;
};

type GithubAccess = {
  readonly repository: typeof GithubRepository.Type;
  readonly branch: GithubConnectedBranch;
  readonly token: Redacted.Redacted<string>;
};

type HttpAccess = {
  readonly url: string;
  readonly authorization: Redacted.Redacted<string>;
};

type CandidateRevision = {
  readonly base: typeof Revision.Type;
  readonly head: typeof Revision.Type;
};

type BundleExport = CandidateRevision & {
  readonly output: string;
};

const isHeaderToken = (token: string) => /^[\x21-\x7e]+$/.test(token);

function startGit(
  directory: string,
  args: readonly string[],
  access: HttpAccess | "local" | undefined,
) {
  const credentials = access === "local" ? undefined : access;
  // An allowlisted environment excludes caller Git config, tracing, helpers,
  // proxies and credentials. Only authenticated commands get the header.
  const searchPath = (process.env["PATH"] ?? "")
    .split(delimiter)
    .filter(isAbsolute)
    .join(delimiter);
  const child = spawn(
    "git",
    [
      "--no-pager",
      "--no-replace-objects",
      "-c",
      "core.hooksPath=/dev/null",
      ...args,
    ],
    {
      cwd: directory,
      env: {
        PATH: searchPath || "/usr/bin:/bin",
        GIT_CONFIG_GLOBAL: "/dev/null",
        GIT_CONFIG_NOSYSTEM: "1",
        GIT_TERMINAL_PROMPT: "0",
        GIT_NO_LAZY_FETCH: "1",
        GIT_ALLOW_PROTOCOL: access === "local" ? "file" : "https",
        ...(credentials && {
          GIT_CONFIG_COUNT: "1",
          GIT_CONFIG_KEY_0: `http.${credentials.url}.extraHeader`,
          GIT_CONFIG_VALUE_0: Redacted.value(credentials.authorization),
        }),
      },
      detached: true,
      stdio: ["ignore", "pipe", "ignore"],
    },
  );
  let closed = false;
  const completion = new Promise<string | null>((done) => {
    let output = "";
    child.stdout.setEncoding("utf8").on("data", (text: string) => {
      if (output.length < 4096) output += text.slice(0, 4096 - output.length);
    });
    child.once("error", () => done(null));
    child.once("close", (code) => {
      closed = true;
      done(code === 0 && output.length < 4096 ? output.trim() : null);
    });
  });
  return {
    completion,
    stop: () => {
      if (!closed && child.pid !== undefined)
        process.kill(-child.pid, "SIGKILL");
    },
  };
}

const git = Effect.fnUntraced(function* (
  directory: string,
  phase: ArtifactsGitError["phase"],
  args: readonly string[],
  access?: HttpAccess | "local",
) {
  const output = yield* Effect.acquireUseRelease(
    Effect.try({
      try: () => startGit(directory, args, access),
      catch: () => ArtifactsGitError.make({ phase }),
    }),
    ({ completion }) =>
      Effect.promise(() => completion).pipe(
        Effect.timeout("90 seconds"),
        Effect.mapError(() => ArtifactsGitError.make({ phase })),
      ),
    ({ stop, completion }) =>
      Effect.try({
        try: stop,
        catch: () => ArtifactsGitError.make({ phase }),
      }).pipe(
        Effect.ignore,
        Effect.andThen(Effect.promise(() => completion)),
        Effect.asVoid,
      ),
  );
  if (output === null) return yield* ArtifactsGitError.make({ phase });
  return output;
});

const remoteGit = (
  directory: string,
  phase: "fetch" | "push",
  access: HttpAccess,
  args: readonly string[],
) =>
  git(directory, phase, ["-c", "http.followRedirects=false", ...args], access);

const artifactsGit = Effect.fnUntraced(function* (
  directory: string,
  phase: "fetch" | "push",
  access: RemoteAccess,
  args: readonly string[],
) {
  const token = Redacted.value(access.token);
  if (!Schema.is(ArtifactsRemote)(access.remote) || !isHeaderToken(token)) {
    return yield* ArtifactsGitError.make({ phase });
  }
  return yield* remoteGit(
    directory,
    phase,
    {
      url: access.remote,
      authorization: Redacted.make(`Authorization: Bearer ${token}`),
    },
    args,
  );
});

const fetchHead = Effect.fn("artifactsGit.fetchHead")(
  (directory: string, access: RemoteAccess) =>
    artifactsGit(directory, "fetch", access, [
      ...fetchOptions,
      "--no-write-fetch-head",
      "--",
      access.remote,
      `HEAD:${bundleRef}`,
    ]),
  Effect.asVoid,
);

const fetchGithubBranch = Effect.fn("artifactsGit.fetchGithubBranch")(
  function* (directory: string, access: GithubAccess) {
    const token = Redacted.value(access.token);
    if (
      !Schema.is(GithubRepository)(access.repository) ||
      !Schema.is(GithubConnectedBranch)(access.branch) ||
      !isHeaderToken(token)
    ) {
      return yield* ArtifactsGitError.make({ phase: "fetch" });
    }

    const url = `https://github.com/${access.repository}.git`;
    const credentials = Buffer.from(`x-access-token:${token}`).toString(
      "base64",
    );
    yield* remoteGit(
      directory,
      "fetch",
      {
        url,
        authorization: Redacted.make(`Authorization: Basic ${credentials}`),
      },
      [...fetchOptions, "--", url, `refs/heads/${access.branch}:${bundleRef}`],
    );
    // Git can resolve a fully qualified refspec to a namespaced alias if the
    // branch is missing. Require the exact branch recorded by the fetch.
    const fetched = yield* Effect.tryPromise({
      try: (signal) =>
        readFile(join(directory, "FETCH_HEAD"), { encoding: "utf8", signal }),
      catch: () => ArtifactsGitError.make({ phase: "fetch" }),
    });
    const fields = fetched.trimEnd().split("\t");
    const [revision, status, source] = fields;
    if (
      fields.length !== 3 ||
      !Schema.is(Revision)(revision) ||
      status !== "" ||
      !source?.startsWith(`branch '${access.branch}' of `)
    ) {
      return yield* ArtifactsGitError.make({ phase: "fetch" });
    }
  },
);

const pushHead = Effect.fn("artifactsGit.pushHead")(function* (
  directory: string,
  access: RemoteAccess,
  expected: typeof Revision.Type,
  head: typeof Revision.Type,
) {
  const refspec = `${bundleRef}:${bundleRef}`;
  const report = yield* artifactsGit(directory, "push", access, [
    "push",
    "--no-verify",
    "--porcelain",
    `--force-with-lease=${bundleRef}:${expected}`,
    "--",
    access.remote,
    refspec,
  ]);
  const result = report
    .split("\n")
    .find((line) => line.split("\t")[1] === refspec);
  // Git can report up-to-date without comparing the lease. That is only an
  // accepted result when the requested prior and new revisions are equal.
  if (
    !result ||
    !(
      result.startsWith(" \t") ||
      (result.startsWith("=\t") && expected === head)
    )
  ) {
    return yield* ArtifactsGitError.make({ phase: "push" });
  }
});

export class ArtifactsGitTransport extends Context.Service<
  ArtifactsGitTransport,
  {
    readonly fetchHead: (
      directory: string,
      access: RemoteAccess,
    ) => Effect.Effect<void, ArtifactsGitError>;
    readonly fetchGithubBranch: (
      directory: string,
      access: GithubAccess,
    ) => Effect.Effect<void, ArtifactsGitError>;
    readonly pushHead: (
      directory: string,
      access: RemoteAccess,
      expected: typeof Revision.Type,
      head: typeof Revision.Type,
    ) => Effect.Effect<void, ArtifactsGitError>;
  }
>()("laranja/hosts/ArtifactsGitTransport") {
  static readonly layer = Layer.succeed(ArtifactsGitTransport, {
    fetchHead,
    fetchGithubBranch,
    pushHead,
  });
}

const stageRepository = Effect.fnUntraced(function* (
  parent: string,
  head: typeof Revision.Type,
) {
  const directory = yield* Effect.acquireRelease(
    Effect.tryPromise({
      try: () => mkdtemp(join(parent, ".laranja-artifacts-")),
      catch: () => ArtifactsGitError.make({ phase: "stage" }),
    }),
    (directory) =>
      Effect.tryPromise({
        try: () => rm(directory, { recursive: true, force: true }),
        catch: () => ArtifactsGitError.make({ phase: "cleanup" }),
      }).pipe(Effect.orDie),
  );
  const repo = join(directory, "repo.git");
  yield* git(directory, "stage", [
    "init",
    "--bare",
    "--template=",
    "--initial-branch=main",
    `--object-format=${head.length === 64 ? "sha256" : "sha1"}`,
    repo,
  ]);
  return { directory, repo };
});

const verifyCandidate = Effect.fnUntraced(function* (
  repo: string,
  candidate: CandidateRevision,
) {
  const head = yield* git(repo, "head", [
    "rev-parse",
    "--verify",
    "HEAD^{commit}",
  ]);
  if (head !== candidate.head)
    return yield* ArtifactsGitError.make({ phase: "head" });
  const baseKind = yield* git(repo, "base", ["cat-file", "-t", candidate.base]);
  if (baseKind !== "commit")
    return yield* ArtifactsGitError.make({ phase: "base" });
  yield* git(repo, "base", [
    "merge-base",
    "--is-ancestor",
    candidate.base,
    candidate.head,
  ]);
});

const exportBundle = Effect.fnUntraced(function* (
  input: BundleExport,
  fetchCandidate: (repo: string) => Effect.Effect<void, ArtifactsGitError>,
) {
  const path = resolve(input.output);
  // Keep staging on the destination filesystem for atomic, no-overwrite publication.
  const { directory, repo } = yield* stageRepository(dirname(path), input.head);
  yield* fetchCandidate(repo);
  yield* verifyCandidate(repo, input);

  const bundle = join(directory, "candidate.bundle");
  yield* git(repo, "bundle", ["bundle", "create", bundle, bundleRef, "HEAD"]);
  yield* Effect.tryPromise({
    try: async () => {
      await chmod(bundle, 0o600);
      await link(bundle, path);
    },
    catch: () => ArtifactsGitError.make({ phase: "publish" }),
  }).pipe(Effect.uninterruptible);
  return { base: input.base, head: input.head, path };
}, Effect.scoped);

export const exportArtifactsBundle = Effect.fn("artifactsGit.exportBundle")(
  function* (input: RemoteAccess & BundleExport) {
    const transport = yield* ArtifactsGitTransport;
    return yield* exportBundle(input, (repo) =>
      transport.fetchHead(repo, input),
    );
  },
);

export const exportGithubBundle = Effect.fn("artifactsGit.exportGithubBundle")(
  function* (input: GithubAccess & BundleExport) {
    const transport = yield* ArtifactsGitTransport;
    return yield* exportBundle(input, (repo) =>
      transport.fetchGithubBranch(repo, input),
    );
  },
);

export const pushArtifactsCandidate = Effect.fn("artifactsGit.pushCandidate")(
  function* (
    input: RemoteAccess &
      CandidateRevision & {
        readonly checkout: string;
        readonly expected: typeof Revision.Type;
      },
  ) {
    const transport = yield* ArtifactsGitTransport;
    const { repo } = yield* stageRepository(tmpdir(), input.head);
    // Import commit objects without credentials. The subsequent push runs from
    // this bare repository with its own config and no candidate checkout.
    yield* git(
      repo,
      "stage",
      [
        ...fetchOptions,
        "--no-write-fetch-head",
        "--",
        resolve(input.checkout),
        `${input.head}:${bundleRef}`,
      ],
      "local",
    );
    yield* verifyCandidate(repo, input);
    // The explicit lease protects the update through the remote write. This
    // check restricts that leased update to a fast-forward from the prior head.
    yield* git(repo, "push", [
      "merge-base",
      "--is-ancestor",
      input.expected,
      input.head,
    ]);
    yield* transport.pushHead(repo, input, input.expected, input.head);
    return { base: input.base, head: input.head, expected: input.expected };
  },
  Effect.scoped,
);
