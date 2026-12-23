import { Context, Effect, Layer, Option, Redacted, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import { GithubBranchName, GithubRepository } from "./github-repository.ts";
import { apiUnavailable, SiteError } from "./github-site-error.ts";

const GithubImportToken = Schema.RedactedFromValue(
  Schema.String.check(
    Schema.isMaxLength(256),
    Schema.isPattern(/^github_pat_[A-Za-z0-9]+_[A-Za-z0-9]+$/u),
  ),
);
const isRepository = Schema.is(GithubRepository);
const isRevision = Schema.is(Revision);
const decodeBranch = Schema.decodeUnknownOption(
  Schema.StringFromUriComponent.pipe(Schema.decodeTo(GithubBranchName)),
);

export class GithubFetch extends Context.Service<
  GithubFetch,
  {
    readonly get: (
      url: string,
      init: RequestInit,
    ) => Effect.Effect<Response, SiteError>;
  }
>()("laranja/hosts/GithubFetch") {
  static readonly layer = Layer.succeed(GithubFetch, {
    get: (url, init) =>
      Effect.tryPromise({
        // The Worker host supplies the Web Fetch boundary.
        // oxlint-disable-next-line effecttsgo/global-fetch-in-effect
        try: (signal) => fetch(url, { ...init, signal }),
        catch: apiUnavailable,
      }),
  });
}

function repositoryRead(path: string) {
  const [, namespace, owner, name, ...resource] = path.split("/");
  if (namespace !== "repos" || owner === undefined || name === undefined)
    return false;
  const repository = owner + "/" + name;
  if (repository !== repository.toLowerCase() || !isRepository(repository))
    return false;
  if (resource.length === 0) return true;
  const [scope, target, sha] = resource;
  if (resource.length === 2 && scope === "branches") {
    const branch = decodeBranch(target);
    return Option.isSome(branch) && encodeURIComponent(branch.value) === target;
  }
  return (
    resource.length === 3 &&
    scope === "git" &&
    (target === "trees" || target === "blobs") &&
    isRevision(sha)
  );
}

function makeTransport(binding?: unknown) {
  return Effect.gen(function* () {
    const token =
      binding === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(GithubImportToken)(binding).pipe(
            Effect.mapError(() =>
              SiteError.make({
                message: "GitHub import credentials are misconfigured.",
              }),
            ),
          );
    const sender = yield* GithubFetch;
    return GithubTransport.of({
      get: Effect.fnUntraced(function* (request: Request) {
        const url = new URL(request.url);
        if (
          request.method !== "GET" ||
          url.origin !== "https://api.github.com" ||
          url.search ||
          url.hash ||
          url.username ||
          url.password ||
          !repositoryRead(url.pathname)
        )
          return yield* apiUnavailable();
        const headers = new Headers({
          Accept:
            request.headers.get("Accept") ?? "application/vnd.github+json",
          "X-GitHub-Api-Version": "2022-11-28",
          "User-Agent": "Laranja",
        });
        // The token format does not attest its permissions. Operators must
        // provision a public-repositories-only, read-only credential.
        if (token)
          headers.set("Authorization", "Bearer " + Redacted.value(token));
        return yield* sender.get(url.origin + url.pathname, {
          method: "GET",
          redirect: "manual",
          credentials: "omit",
          cache: "no-store",
          headers,
        });
      }),
    });
  });
}

export class GithubTransport extends Context.Service<
  GithubTransport,
  {
    readonly get: (request: Request) => Effect.Effect<Response, SiteError>;
  }
>()("laranja/hosts/GithubTransport") {
  static readonly layer = Layer.effect(GithubTransport, makeTransport()).pipe(
    Layer.provide(GithubFetch.layer),
  );
}

export function githubTransportLayer(
  binding?: unknown,
  sender?: Layer.Layer<GithubFetch>,
) {
  return binding === undefined && sender === undefined
    ? GithubTransport.layer
    : Layer.effect(GithubTransport, makeTransport(binding)).pipe(
        Layer.provide(sender ?? GithubFetch.layer),
      );
}
