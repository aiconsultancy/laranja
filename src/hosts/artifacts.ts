import {
  Clock,
  Context,
  DateTime,
  Effect,
  Layer,
  Redacted,
  Schedule,
  Schema,
} from "effect";
import {
  FetchHttpClient,
  HttpBody,
  HttpClient,
  HttpClientRequest,
} from "effect/http";

import { Revision } from "../preview-plan/index.ts";
import { account } from "./cloud.ts";

export const ArtifactsNamespace = Schema.String.check(
  Schema.isMinLength(2),
  Schema.isMaxLength(63),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*[a-zA-Z0-9._]$/u),
).pipe(Schema.brand("ArtifactsNamespace"));
export const ArtifactsRepositoryName = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
).pipe(Schema.brand("ArtifactsRepositoryName"));
export const ArtifactsRepositoryId = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9._-]*$/u),
).pipe(Schema.brand("ArtifactsRepositoryId"));
export const ArtifactsRemote = Schema.String.check(
  Schema.isPattern(
    /^https:\/\/[a-f0-9]{32}\.artifacts\.cloudflare\.net\/git\/[a-zA-Z0-9][a-zA-Z0-9._-]*\/[a-zA-Z0-9][a-zA-Z0-9._-]*\.git$/u,
  ),
).pipe(Schema.brand("ArtifactsRemote"));
export const ArtifactsTokenId = Schema.String.check(
  Schema.isPattern(/^[a-z0-9]{16}$/u),
).pipe(Schema.brand("ArtifactsTokenId"));

export const ArtifactsRepository = Schema.Struct({
  id: ArtifactsRepositoryId,
  name: ArtifactsRepositoryName,
  remote: ArtifactsRemote,
});
export type ArtifactsNamespace = typeof ArtifactsNamespace.Type;
export type ArtifactsRepositoryName = typeof ArtifactsRepositoryName.Type;
export type ArtifactsRepositoryId = typeof ArtifactsRepositoryId.Type;
export type ArtifactsRemote = typeof ArtifactsRemote.Type;
export type ArtifactsTokenId = typeof ArtifactsTokenId.Type;
export type ArtifactsRepository = typeof ArtifactsRepository.Type;

const BearerValue = Schema.String.check(Schema.isPattern(/^[!-~]+$/u));
const isBearerValue = Schema.is(BearerValue);
const encodeRequest = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown),
);
const TokenScope = Schema.Literals(["read", "write"]);
const Token = Schema.Struct({
  id: ArtifactsTokenId,
  plaintext: Schema.RedactedFromValue(BearerValue),
  scope: TokenScope,
  expires_at: Schema.DateTimeUtcFromString,
});
const Refs = Schema.Struct({
  head: Schema.Struct({ target: Schema.String, hash: Schema.NullOr(Revision) }),
});
const RevokedToken = Schema.Struct({ id: ArtifactsTokenId });
const InitialToken = Schema.Tuple([RevokedToken]);
const Success = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Unknown,
});
const ttlSeconds = 900;

type Scope = typeof TokenScope.Type;
interface RepositoryToken {
  readonly id: ArtifactsTokenId;
  readonly plaintext: Redacted.Redacted<string>;
  readonly expiresAt: string;
}

const Operation = Schema.Literals([
  "configure",
  "describe",
  "head",
  "fork",
  "token",
  "revoke",
]);
export class ArtifactsError extends Schema.TaggedError<ArtifactsError>()(
  "ArtifactsError",
  {
    operation: Operation,
    message: Schema.String,
    status: Schema.optionalKey(Schema.Number),
    repository: Schema.optionalKey(ArtifactsRepository),
  },
) {}

const failed = (
  operation: typeof Operation.Type,
  message: string,
  status?: number,
) =>
  ArtifactsError.make({
    operation,
    message,
    ...(status === undefined ? {} : { status }),
  });

const apiRoot = "https://api.cloudflare.com/client/v4/";

type Method = "GET" | "POST" | "DELETE";
interface CloudJsonRequest extends RequestInit {
  readonly method: Method;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly redirect: "error";
  readonly cache: "no-store";
  readonly credentials: "omit";
}

interface RequestOptions {
  readonly method: Method;
  readonly operation: typeof Operation.Type;
  readonly path: string;
  readonly body?: object;
}

export class ArtifactsFetch extends Context.Service<
  ArtifactsFetch,
  {
    readonly send: (
      url: string,
      init: CloudJsonRequest,
      operation: typeof Operation.Type,
    ) => Effect.Effect<
      {
        readonly status: number;
        readonly body: unknown;
      },
      ArtifactsError
    >;
  }
>()("laranja/hosts/ArtifactsFetch") {
  static readonly layer = Layer.effect(
    ArtifactsFetch,
    HttpClient.HttpClient.pipe(
      Effect.map((client) =>
        ArtifactsFetch.of({
          send: Effect.fnUntraced(
            function* (url, init, operation) {
              if (!url.startsWith(apiRoot))
                return yield* failed(
                  operation,
                  "Cloudflare Artifacts request has an invalid origin.",
                );
              const { method, headers, body, redirect, cache, credentials } =
                init;
              const request = HttpClientRequest.make(method)(url, { headers });
              const response = yield* client
                .execute(
                  body === undefined
                    ? request
                    : HttpClientRequest.setBody(
                        HttpBody.raw(body, { contentType: "application/json" }),
                      )(request),
                )
                .pipe(
                  Effect.provideService(FetchHttpClient.RequestInit, {
                    redirect,
                    cache,
                    credentials,
                  }),
                );
              return {
                status: response.status,
                body:
                  response.status >= 200 && response.status < 300
                    ? yield* response.json
                    : undefined,
              };
            },
            (effect, _url, _init, operation) =>
              effect.pipe(
                Effect.provideService(
                  HttpClient.TracerDisabledWhen,
                  () => true,
                ),
                Effect.mapError((error) =>
                  error._tag === "ArtifactsError"
                    ? error
                    : failed(
                        operation,
                        "Cloudflare Artifacts request or response body unavailable.",
                      ),
                ),
                Effect.timeoutOrElse({
                  duration: "20 seconds",
                  orElse: () =>
                    failed(
                      operation,
                      "Cloudflare Artifacts request timed out.",
                    ),
                }),
              ),
          ),
        }),
      ),
    ),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}

interface ArtifactsConfig {
  readonly accountId: typeof account.Type;
  readonly namespace: ArtifactsNamespace;
  readonly apiToken: Redacted.Redacted<string>;
}

interface ArtifactsOperations {
  readonly describe: (
    name: ArtifactsRepositoryName,
  ) => Effect.Effect<ArtifactsRepository, ArtifactsError>;
  readonly head: (
    repository: ArtifactsRepository,
  ) => Effect.Effect<typeof Revision.Type, ArtifactsError>;
  readonly fork: (
    base: ArtifactsRepository,
    candidate: ArtifactsRepositoryName,
    expectedBase: typeof Revision.Type,
  ) => Effect.Effect<ArtifactsRepository, ArtifactsError>;
  readonly token: (
    repository: ArtifactsRepository,
    scope: Scope,
  ) => Effect.Effect<RepositoryToken, ArtifactsError>;
  readonly revoke: (
    id: ArtifactsTokenId,
  ) => Effect.Effect<void, ArtifactsError>;
}

const prepare = Effect.fnUntraced(function* (config: ArtifactsConfig) {
  if (!config.apiToken.pipe(Redacted.value, isBearerValue))
    return yield* failed(
      "configure",
      "Cloudflare Artifacts API credential is invalid.",
    );
  const sender = yield* ArtifactsFetch;
  const endpoint = `${apiRoot}accounts/${config.accountId}/artifacts/namespaces/${config.namespace}`;
  const gitNamespace = `https://${config.accountId}.artifacts.cloudflare.net/git/${config.namespace}`;
  const repoPath = (name: ArtifactsRepositoryName) => `/repos/${name}`;

  const request = <S extends Schema.ConstraintDecoder<unknown>>(
    result: S,
    options: RequestOptions,
  ) =>
    Effect.gen(function* () {
      const { operation, method, path, body } = options;
      const payload =
        body === undefined
          ? undefined
          : yield* encodeRequest(body).pipe(
              Effect.mapError(() =>
                failed(
                  operation,
                  "Cloudflare Artifacts request body is invalid.",
                ),
              ),
            );
      const response = yield* sender.send(
        endpoint + path,
        {
          method,
          redirect: "error",
          cache: "no-store",
          credentials: "omit",
          headers: {
            Accept: "application/json",
            Authorization: `Bearer ${Redacted.value(config.apiToken)}`,
            ...(body === undefined
              ? {}
              : { "Content-Type": "application/json" }),
          },
          ...(payload === undefined ? {} : { body: payload }),
        },
        operation,
      );
      if (response.status < 200 || response.status >= 300)
        return yield* failed(
          operation,
          `Cloudflare Artifacts returned HTTP ${response.status}.`,
          response.status,
        );
      return yield* Schema.decodeUnknownEffect(Success)(response.body).pipe(
        Effect.flatMap((envelope) =>
          Schema.decodeUnknownEffect(result)(envelope.result),
        ),
        Effect.mapError(() =>
          failed(
            operation,
            "Cloudflare Artifacts returned an invalid success response.",
            response.status,
          ),
        ),
      );
    });

  const checkRemote = (
    repository: ArtifactsRepository,
    name: ArtifactsRepositoryName,
    operation: typeof Operation.Type,
  ) =>
    repository.name === name &&
    repository.remote === `${gitNamespace}/${name}.git`
      ? Effect.succeed(repository)
      : failed(
          operation,
          "Cloudflare Artifacts returned a repository outside the requested scope.",
        );

  const describe = Effect.fn("Artifacts.describe")(function* (
    name: ArtifactsRepositoryName,
  ) {
    const repository = yield* request(ArtifactsRepository, {
      method: "GET",
      operation: "describe",
      path: repoPath(name),
    });
    return yield* checkRemote(repository, name, "describe");
  });

  const ensureRepository = Effect.fnUntraced(function* (
    repository: ArtifactsRepository,
    operation: typeof Operation.Type,
  ) {
    yield* checkRemote(repository, repository.name, operation);
    const current = yield* describe(repository.name);
    if (repository.id !== current.id)
      return yield* failed(
        operation,
        "Cloudflare Artifacts repository identity changed.",
      );
  });

  const head = Effect.fn("Artifacts.head")(function* (
    repository: ArtifactsRepository,
  ) {
    yield* ensureRepository(repository, "head");
    const { head } = yield* request(Refs, {
      method: "GET",
      operation: "head",
      path: `${repoPath(repository.name)}/refs?limit=1`,
    });
    yield* ensureRepository(repository, "head");
    if (head.target !== "refs/heads/main")
      return yield* failed(
        "head",
        "Cloudflare Artifacts HEAD must point to refs/heads/main.",
      );
    if (!head.hash)
      return yield* failed("head", "Cloudflare Artifacts HEAD has no commit.");
    return head.hash;
  });

  const revoke = Effect.fn("Artifacts.revoke")(function* (
    id: ArtifactsTokenId,
  ) {
    const revoked = yield* request(RevokedToken, {
      method: "DELETE",
      operation: "revoke",
      path: `/tokens/${id}`,
    }).pipe(
      // Cloudflare resolves newly minted IDs via an eventually consistent index.
      Effect.retry({
        while: (error) => error.status === 404,
        times: 3,
        schedule: Schedule.spaced("500 millis"),
      }),
    );
    if (revoked.id !== id)
      return yield* failed(
        "revoke",
        "Cloudflare Artifacts returned a different token ID.",
      );
  });

  const fork = Effect.fn("Artifacts.fork")(function* (
    base: ArtifactsRepository,
    candidate: ArtifactsRepositoryName,
    expectedBase: typeof Revision.Type,
  ) {
    if (base.name === candidate)
      return yield* failed(
        "fork",
        "Cloudflare Artifacts requires a distinct candidate repository.",
      );
    if ((yield* head(base)) !== expectedBase)
      return yield* failed(
        "fork",
        "Cloudflare Artifacts base HEAD changed before forking.",
      );
    const created = yield* request(ArtifactsRepository, {
      method: "POST",
      operation: "fork",
      path: `${repoPath(base.name)}/fork`,
      body: { name: candidate, default_branch_only: true, read_only: false },
    });
    const repository = yield* checkRemote(created, candidate, "fork");
    return yield* Effect.gen(function* () {
      yield* ensureRepository(repository, "fork");
      // Fork responses include a bootstrap credential. Drop the plaintext and retire
      // the initial token before any candidate gets separate scoped credentials.
      const [initial] = yield* request(InitialToken, {
        method: "GET",
        operation: "fork",
        path: `${repoPath(candidate)}/tokens?state=active&per_page=2`,
      });
      yield* ensureRepository(repository, "fork");
      yield* revoke(initial.id);
      if ((yield* head(repository)) !== expectedBase)
        return yield* failed(
          "fork",
          "Cloudflare Artifacts fork HEAD does not match the verified base.",
        );
      return repository;
    }).pipe(
      Effect.mapError(({ operation, message, status }) =>
        ArtifactsError.make({
          operation,
          message,
          ...(status === undefined ? {} : { status }),
          repository,
        }),
      ),
    );
  });

  const token = Effect.fn("Artifacts.token")(function* (
    repository: ArtifactsRepository,
    scope: Scope,
  ) {
    yield* ensureRepository(repository, "token");
    const before = yield* Clock.currentTimeMillis;
    const result = yield* request(Schema.Unknown, {
      method: "POST",
      operation: "token",
      path: "/tokens",
      body: { repo: repository.name, scope, ttl: ttlSeconds },
    });
    const invalidGrant = () =>
      failed(
        "token",
        "Cloudflare Artifacts returned a token with unexpected scope or expiry.",
      );
    const { id } = yield* Schema.decodeUnknownEffect(RevokedToken)(result).pipe(
      Effect.mapError(invalidGrant),
    );
    const grant = yield* Effect.gen(function* () {
      const grant = yield* Schema.decodeUnknownEffect(Token)(result).pipe(
        Effect.mapError(invalidGrant),
      );
      const expires = DateTime.toEpochMillis(grant.expires_at);
      const now = yield* Clock.currentTimeMillis;
      if (
        grant.scope !== scope ||
        expires <= now ||
        expires > before + (ttlSeconds + 30) * 1_000
      )
        return yield* invalidGrant();
      yield* ensureRepository(repository, "token");
      return grant;
    }).pipe(Effect.tapError(() => revoke(id)));
    return {
      id: grant.id,
      plaintext: grant.plaintext,
      expiresAt: DateTime.formatIso(grant.expires_at),
    };
  });

  return ArtifactsClient.of({
    describe,
    head,
    fork,
    token,
    revoke,
  });
});

export class ArtifactsClient extends Context.Service<
  ArtifactsClient,
  ArtifactsOperations
>()("laranja/hosts/ArtifactsClient") {
  static readonly layer = (
    config: ArtifactsConfig,
    sender = ArtifactsFetch.layer,
  ) =>
    Layer.effect(ArtifactsClient, prepare(config)).pipe(Layer.provide(sender));
}
