import { createPrivateKey } from "node:crypto";

import {
  Cause,
  Clock,
  Console,
  Context,
  DateTime,
  Effect,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { SignJWT } from "jose";

import { Revision } from "../preview-plan/index.ts";
import { CleanupFailed } from "./change-signals.ts";
import {
  GithubAppError,
  GithubAppHttp,
  githubAppFailure,
  type GithubAppRequest,
  type GithubAppResponse,
} from "./github-app-http.ts";
import {
  GithubAccountId,
  GithubAppId,
  GithubConnectedBranch,
  GithubConnection,
  GithubInstallationId,
  GithubRepositoryId,
} from "./github-connection.ts";
import { GithubRepository } from "./github-repository.ts";

export { GithubAppError } from "./github-app-http.ts";

const Installation = Schema.Struct({
  id: GithubInstallationId,
  app_id: GithubAppId,
  target_id: GithubAccountId,
  target_type: Schema.Literals(["User", "Organization"]),
  account: Schema.Struct({ id: GithubAccountId, login: Schema.String }),
  suspended_at: Schema.NullOr(Schema.String),
});

const ScopedRepository = Schema.Struct({
  id: GithubRepositoryId,
  full_name: GithubRepository,
  owner: Schema.Struct({ id: GithubAccountId }),
});

const ScopedRepositories = Schema.Struct({
  total_count: Schema.Literal(1),
  repositories: Schema.Tuple([ScopedRepository]),
});

const TokenEnvelope = Schema.Struct({
  token: Schema.RedactedFromValue(
    Schema.String.check(
      Schema.isMaxLength(4096),
      Schema.isPattern(/^ghs_[A-Za-z0-9._~-]+$/u),
    ),
  ),
  // Acquire the token before checking its grant so a refused grant is revoked.
  expires_at: Schema.optionalKey(Schema.Unknown),
  permissions: Schema.optionalKey(Schema.Unknown),
});

const TokenGrant = Schema.Struct({
  expires_at: Schema.DateTimeUtcFromString,
  permissions: Schema.Record(Schema.String, Schema.String),
});

const Commit = Schema.Struct({ sha: Revision });
const Branch = Schema.Struct({ name: GithubConnectedBranch, commit: Commit });
const Comparison = Schema.Struct({
  base_commit: Commit,
  merge_base_commit: Commit,
  status: Schema.Literals(["ahead", "behind", "diverged", "identical"]),
  ahead_by: Schema.Int,
  behind_by: Schema.Int,
});

interface GithubAppCredentials {
  readonly appId: GithubAppId;
  readonly privateKey: Redacted.Redacted<string>;
}

interface GithubCandidateRequest {
  readonly connection: GithubConnection;
  readonly baseBranch: GithubConnectedBranch;
  readonly candidateBranches: readonly GithubConnectedBranch[];
  readonly pinnedBase: typeof Revision.Type;
}

interface GithubCandidateHeads {
  readonly base: typeof Revision.Type;
  readonly candidates: ReadonlyMap<
    GithubConnectedBranch,
    typeof Revision.Type | null
  >;
}

interface Lease {
  readonly token: Redacted.Redacted<string>;
  readonly expiresAt: number;
}

export class GithubApp extends Context.Service<
  GithubApp,
  {
    readonly readCandidates: (
      input: GithubCandidateRequest,
    ) => Effect.Effect<GithubCandidateHeads, GithubAppError>;
    readonly withToken: <A, E, R>(
      connection: GithubConnection,
      use: (token: Redacted.Redacted<string>) => Effect.Effect<A, E, R>,
    ) => Effect.Effect<A, E | GithubAppError, R>;
  }
>()("laranja/hosts/GithubApp") {}

const invalidResponse = () =>
  githubAppFailure("invalid-response", "GitHub returned an invalid response.");
const unconfirmedMint = () =>
  githubAppFailure(
    "unconfirmed-mint",
    "GitHub may have issued a token that Laranja cannot revoke. Check the installation before retrying.",
  );
// Report at the grant boundary, while interruption is masked.
const reportUnconfirmed = (error: GithubAppError) =>
  CleanupFailed.pipe(
    Effect.flatten,
    Effect.andThen(Console.error(error.message)),
  );
const badKey = () =>
  githubAppFailure("configuration", "The GitHub App signing key is invalid.");
const expired = () =>
  githubAppFailure("expired", "The GitHub App installation token expired.");
const ownershipChanged = () =>
  githubAppFailure(
    "identity",
    "GitHub did not confirm the connected repository and installation owner.",
  );

function refusal(response: GithubAppResponse) {
  if (response.rateLimited || response.status === 429)
    return githubAppFailure(
      "rate-limit",
      "GitHub rate limited the connected repository request.",
      response.status,
    );
  return response.status >= 500
    ? githubAppFailure(
        "unavailable",
        "The GitHub App API is unavailable.",
        response.status,
      )
    : githubAppFailure(
        "refused",
        "GitHub refused access to the connected repository or ref.",
        response.status,
      );
}

function decode<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  const parse = Schema.decodeUnknownEffect(schema);
  return (input: unknown) =>
    parse(input).pipe(Effect.mapError(invalidResponse));
}

const decodeInstallation = decode(Installation);
const decodeScopedRepositories = decode(ScopedRepositories);
const decodeTokenEnvelope = decode(TokenEnvelope);
const decodeTokenGrant = decode(TokenGrant);
const decodeBranch = decode(Branch);
const decodeComparison = decode(Comparison);
const isAppId = Schema.is(GithubAppId);
const isConnection = Schema.is(GithubConnection);
const isBranch = Schema.is(GithubConnectedBranch);
const isRevision = Schema.is(Revision);
const hourMillis = 60 * 60 * 1000;

const checkFresh = Effect.fnUntraced(function* (lease: Lease) {
  const now = yield* Clock.currentTimeMillis;
  if (lease.expiresAt <= now) return yield* expired();
  return lease.expiresAt - now;
});

function makeGithubApp(credentials: GithubAppCredentials) {
  return Effect.gen(function* () {
    if (!isAppId(credentials.appId))
      return yield* githubAppFailure(
        "configuration",
        "The GitHub App ID is invalid.",
      );
    const key = yield* Effect.try({
      try: () =>
        createPrivateKey({
          key: Redacted.value(credentials.privateKey),
          format: "pem",
        }),
      catch: badKey,
    });
    if (key.asymmetricKeyType !== "rsa") return yield* badKey();
    const http = yield* GithubAppHttp;

    // The timeout runs the HTTP request in a child fibre. Its interruptibility
    // lets the deadline cancel stalled I/O. The parent stays masked during
    // acquisition and release so CLI signals wait for the bounded result.
    const send = (request: GithubAppRequest) =>
      http.send(request).pipe(
        Effect.interruptible,
        Effect.timeoutOrElse({
          duration: "10 seconds",
          orElse: () =>
            Effect.fail(
              githubAppFailure(
                "unavailable",
                "The GitHub App API request timed out.",
              ),
            ),
        }),
      );

    const verifyInstallation = Effect.fnUntraced(function* (
      connection: GithubConnection,
    ) {
      if (!isConnection(connection) || credentials.appId !== connection.appId)
        return yield* ownershipChanged();
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const credential = yield* Effect.tryPromise({
        try: () =>
          new SignJWT({})
            .setProtectedHeader({ alg: "RS256" })
            .setIssuer(String(credentials.appId))
            .setIssuedAt(now - 60)
            .setExpirationTime(now + 300)
            .sign(key),
        catch: badKey,
      }).pipe(Effect.map(Redacted.make));
      const response = yield* send({
        method: "GET",
        path: `/repos/${connection.repository}/installation`,
        credential,
      });
      if (response.status !== 200) return yield* refusal(response);
      const installation = yield* decodeInstallation(response.body);
      if (
        installation.id !== connection.installationId ||
        installation.app_id !== connection.appId ||
        installation.target_id !== connection.accountId ||
        installation.account.id !== connection.accountId ||
        connection.repository.split("/")[0]?.toLowerCase() !==
          installation.account.login.toLowerCase() ||
        installation.suspended_at !== null
      )
        return yield* ownershipChanged();
      return credential;
    });

    const mint = Effect.fnUntraced(function* (
      connection: GithubConnection,
      credential: Redacted.Redacted<string>,
    ) {
      const response = yield* send({
        method: "POST",
        path: `/app/installations/${connection.installationId}/access_tokens`,
        credential,
        body: {
          repository_ids: [connection.repositoryId],
          permissions: { contents: "read", metadata: "read" },
        },
      }).pipe(Effect.mapError(unconfirmedMint));
      if (
        response.status >= 500 ||
        (response.status >= 200 &&
          response.status < 300 &&
          response.status !== 201)
      )
        return yield* unconfirmedMint();
      if (response.status !== 201) return yield* refusal(response);
      return yield* decodeTokenEnvelope(response.body).pipe(
        Effect.mapError(unconfirmedMint),
      );
    });

    const revoke = (credential: Redacted.Redacted<string>) =>
      send({ method: "DELETE", path: "/installation/token", credential }).pipe(
        Effect.flatMap((response) =>
          response.status === 204 || response.status === 401
            ? Effect.void
            : Effect.fail(
                githubAppFailure(
                  "revocation",
                  "GitHub did not confirm installation token revocation.",
                  response.status,
                ),
              ),
        ),
        Effect.mapError((error) =>
          githubAppFailure(
            "revocation",
            "GitHub did not confirm installation token revocation.",
            error.status,
          ),
        ),
        Effect.tapError(reportUnconfirmed),
      );

    const get = Effect.fnUntraced(function* (lease: Lease, path: string) {
      yield* checkFresh(lease);
      const response = yield* send({
        method: "GET",
        path,
        credential: lease.token,
      });
      // Preserve explicit refusals even if the request crossed the expiry time.
      if (response.status === 200) yield* checkFresh(lease);
      return response;
    });

    const verifyScope = Effect.fnUntraced(function* (
      connection: GithubConnection,
      lease: Lease,
    ) {
      const response = yield* get(
        lease,
        "/installation/repositories?per_page=2",
      );
      if (response.status !== 200) return yield* refusal(response);
      const {
        repositories: [repository],
      } = yield* decodeScopedRepositories(response.body);
      if (
        repository.id !== connection.repositoryId ||
        repository.full_name.toLowerCase() !==
          connection.repository.toLowerCase() ||
        repository.owner.id !== connection.accountId
      )
        return yield* ownershipChanged();
    });

    const withLease = Effect.fnUntraced(function* <A, E, R>(
      connection: GithubConnection,
      use: (lease: Lease) => Effect.Effect<A, E, R>,
    ) {
      const credential = yield* verifyInstallation(connection);
      return yield* Effect.acquireUseRelease(
        mint(connection, credential).pipe(
          Effect.tapError((error) =>
            error.reason === "unconfirmed-mint"
              ? reportUnconfirmed(error)
              : Effect.void,
          ),
        ),
        Effect.fnUntraced(function* (grant) {
          const { expires_at, permissions } = yield* decodeTokenGrant(grant);
          const expiresAt = DateTime.toEpochMillis(expires_at);
          const now = yield* Clock.currentTimeMillis;
          if (
            expiresAt > now + hourMillis + 60_000 ||
            permissions["contents"] !== "read" ||
            !Object.entries(permissions).every(
              ([name, value]) =>
                (name === "contents" || name === "metadata") &&
                value === "read",
            )
          )
            return yield* githubAppFailure(
              "refused",
              "GitHub did not issue a short-lived read-only installation token.",
            );
          const lease = { token: grant.token, expiresAt };
          yield* verifyScope(connection, lease);
          return yield* use(lease);
        }),
        ({ token }) => revoke(token),
      );
    });

    const readBranch = Effect.fnUntraced(function* (
      repositoryPath: string,
      lease: Lease,
      branch: GithubConnectedBranch,
      allowAbsent: boolean,
    ) {
      const response = yield* get(
        lease,
        `${repositoryPath}/branches/${encodeURIComponent(branch)}`,
      );
      if (allowAbsent && response.status === 404) return null;
      if (response.status !== 200) return yield* refusal(response);
      const observed = yield* decodeBranch(response.body);
      if (observed.name !== branch) return yield* ownershipChanged();
      return observed.commit.sha;
    });

    const readAndCompare = Effect.fnUntraced(function* (
      repositoryPath: string,
      lease: Lease,
      branch: GithubConnectedBranch,
      base: typeof Revision.Type,
    ) {
      const head = yield* readBranch(repositoryPath, lease, branch, true);
      if (head === null) return null;
      const response = yield* get(
        lease,
        `${repositoryPath}/compare/${base}...${head}?per_page=1`,
      );
      if (response.status !== 200) return yield* refusal(response);
      const comparison = yield* decodeComparison(response.body);
      if (
        comparison.base_commit.sha !== base ||
        comparison.merge_base_commit.sha !== base ||
        comparison.behind_by !== 0 ||
        (head === base
          ? comparison.status !== "identical" || comparison.ahead_by !== 0
          : comparison.status !== "ahead" || comparison.ahead_by <= 0)
      )
        return yield* githubAppFailure(
          "ancestry",
          "The connected candidate does not descend from its pinned base.",
        );
      return head;
    });

    const readCandidates = Effect.fn("githubApp.readCandidates")(function* (
      input: GithubCandidateRequest,
    ) {
      const { connection, baseBranch, candidateBranches, pinnedBase } = input;
      if (
        !isBranch(baseBranch) ||
        !isRevision(pinnedBase) ||
        candidateBranches.length > 8 ||
        new Set(candidateBranches).size !== candidateBranches.length ||
        candidateBranches.some(
          (branch) => !isBranch(branch) || branch === baseBranch,
        )
      )
        return yield* githubAppFailure(
          "configuration",
          "The connected GitHub candidate refs are invalid.",
        );
      const repositoryPath = `/repos/${connection.repository}`;
      const read = withLease(
        connection,
        Effect.fnUntraced(function* (lease) {
          const base = yield* readBranch(
            repositoryPath,
            lease,
            baseBranch,
            false,
          );
          if (base === null) return yield* invalidResponse();
          const candidates = new Map<
            GithubConnectedBranch,
            typeof Revision.Type | null
          >();
          if (base !== pinnedBase) return { base, candidates };
          const heads = yield* Effect.forEach(
            candidateBranches,
            (branch) =>
              readAndCompare(repositoryPath, lease, branch, pinnedBase).pipe(
                Effect.map((head) => [branch, head] as const),
              ),
            { concurrency: 2 },
          );
          if (heads.some(([, head]) => head === null))
            yield* verifyScope(connection, lease);
          const currentBase = yield* readBranch(
            repositoryPath,
            lease,
            baseBranch,
            false,
          );
          if (currentBase === null) return yield* invalidResponse();
          if (currentBase === pinnedBase) {
            for (const [branch, head] of heads) candidates.set(branch, head);
          }
          return { base: currentBase, candidates };
        }),
      );
      // Re-read every ref under a new verified grant. Never retry a refusal.
      return yield* read.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => {
            const [reason] = cause.reasons;
            if (
              cause.reasons.length === 1 &&
              reason !== undefined &&
              Cause.isFailReason(reason) &&
              reason.error.reason === "expired"
            )
              return read;
            return Effect.failCause(cause);
          },
        ),
      );
    });

    return GithubApp.of({
      readCandidates,
      withToken: (connection, use) =>
        withLease(
          connection,
          Effect.fnUntraced(function* (lease) {
            const remaining = yield* checkFresh(lease);
            return yield* use(lease.token).pipe(
              Effect.timeoutOrElse({
                duration: Math.min(remaining, 120_000),
                orElse: () =>
                  Effect.fail(
                    githubAppFailure(
                      "expired",
                      "The scoped GitHub repository operation timed out.",
                    ),
                  ),
              }),
            );
          }),
        ),
    });
  });
}

export function githubAppLayer(
  credentials: GithubAppCredentials,
  sender: Layer.Layer<GithubAppHttp> = GithubAppHttp.layer,
) {
  return Layer.effect(GithubApp, makeGithubApp(credentials)).pipe(
    Layer.provide(sender),
  );
}
