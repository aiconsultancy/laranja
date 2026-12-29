import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";

import {
  Cause,
  Clock,
  DateTime,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { jwtVerify } from "jose";

import { CleanupFailed } from "../src/hosts/change-signals.ts";
import {
  GithubAppHttp,
  type GithubAppRequest,
  type GithubAppResponse,
} from "../src/hosts/github-app-http.ts";
import { GithubApp, githubAppLayer } from "../src/hosts/github-app.ts";
import {
  GithubConnectedBranch,
  GithubConnection,
} from "../src/hosts/github-connection.ts";
import { Revision } from "../src/preview-plan/index.ts";

const connection = Schema.decodeSync(GithubConnection)({
  appId: 16,
  installationId: 21,
  accountId: 32,
  repositoryId: 43,
  repository: "Example/Change",
});
const baseBranch = GithubConnectedBranch.make("main");
const candidateBranch = GithubConnectedBranch.make("change/first");
const missingBranch = GithubConnectedBranch.make("change/missing");
const pinnedBase = Revision.make("1".repeat(40));
const latestBase = Revision.make("2".repeat(40));
const candidate = Revision.make("3".repeat(40));
const repositoryPath = `/repos/${connection.repository}`;
const basePath = `${repositoryPath}/branches/main`;
const candidatePath = `${repositoryPath}/branches/change%2Ffirst`;
const missingPath = `${repositoryPath}/branches/change%2Fmissing`;
const jwtPath = `${repositoryPath}/installation`;
const issuePath = `/app/installations/${connection.installationId}/access_tokens`;
const scopePath = "/installation/repositories?per_page=2";
const revokePath = "/installation/token";
const comparePath = `${repositoryPath}/compare/${pinnedBase}...${candidate}?per_page=1`;
const installation = {
  id: connection.installationId,
  app_id: connection.appId,
  target_id: connection.accountId,
  target_type: "Organization",
  account: { id: connection.accountId, login: "example" },
  suspended_at: null,
};
const scopedRepository = {
  id: connection.repositoryId,
  full_name: "example/change",
  owner: { id: connection.accountId },
};
const comparison = {
  base_commit: { sha: pinnedBase },
  merge_base_commit: { sha: pinnedBase },
  status: "ahead",
  ahead_by: 1,
  behind_by: 0,
};

function fixture(
  override?: (
    request: GithubAppRequest,
    normal: GithubAppResponse,
  ) => Effect.Effect<GithubAppResponse>,
) {
  const keys = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const requests: { method: string; path: string; token?: string }[] = [];
  let issued = 0;
  const layer = githubAppLayer(
    {
      appId: connection.appId,
      privateKey: Redacted.make(
        keys.privateKey.export({ type: "pkcs1", format: "pem" }),
      ),
    },
    Layer.succeed(GithubAppHttp, {
      send: Effect.fnUntraced(function* (request: GithubAppRequest) {
        const { method, path } = request;
        const token = Redacted.value(request.credential);
        const now = yield* Clock.currentTimeMillis;
        let normal: GithubAppResponse;
        if (path === jwtPath || path === issuePath) {
          requests.push({ method, path });
          const { payload, protectedHeader } = yield* Effect.promise(() =>
            jwtVerify(token, keys.publicKey, {
              algorithms: ["RS256"],
              issuer: String(connection.appId),
              currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(now)),
            }),
          );
          expect(protectedHeader.alg).toBe("RS256");
          // The synthetic provider and signer share a TestClock. Real RSA
          // signing can otherwise cross a second before this request arrives.
          expect(payload.iat).toBe(Math.floor(now / 1000) - 60);
          expect(payload.exp).toBe(Math.floor(now / 1000) + 300);
          normal = { status: 200, body: installation };
          if (path === issuePath) {
            expect(method).toBe("POST");
            expect(request.body).toEqual({
              repository_ids: [connection.repositoryId],
              permissions: { contents: "read", metadata: "read" },
            });
            issued += 1;
            normal = {
              status: 201,
              body: {
                token: syntheticToken(issued),
                expires_at: DateTime.formatIso(
                  DateTime.makeUnsafe(now + 3_600_000),
                ),
                permissions: { contents: "read", metadata: "read" },
              },
            };
          }
        } else {
          expect(token).toBe(syntheticToken(issued));
          requests.push({ method, path, token });
          if (path === revokePath) normal = { status: 204 };
          else if (path === scopePath)
            normal = {
              status: 200,
              body: { total_count: 1, repositories: [scopedRepository] },
            };
          else if (path === basePath)
            normal = {
              status: 200,
              body: { name: baseBranch, commit: { sha: pinnedBase } },
            };
          else if (path === candidatePath)
            normal = {
              status: 200,
              body: { name: candidateBranch, commit: { sha: candidate } },
            };
          else if (path === missingPath) normal = { status: 404 };
          else if (path === comparePath)
            normal = { status: 200, body: comparison };
          else throw new Error("Unexpected connected GitHub fixture request.");
        }
        return yield* override?.(request, normal) ?? Effect.succeed(normal);
      }),
    }),
  );
  return { layer, requests };
}

const syntheticToken = (issued: number) =>
  issued === 1
    ? "ghs_synthetic_1"
    : `ghs_16_eyJhbGciOiJSUzI1NiJ9.eyJpc3MiOiIxNiJ9.synthetic-${issued}`;

const read = (
  candidateBranches: readonly GithubConnectedBranch[] = [candidateBranch],
) =>
  GithubApp.pipe(
    Effect.flatMap((app) =>
      app.readCandidates({
        connection,
        baseBranch,
        candidateBranches,
        pinnedBase,
      }),
    ),
  );

test("verifies a scoped App grant, compares pinned SHAs and checks a missing branch", () => {
  const provider = fixture();
  return Effect.runPromise(
    Effect.gen(function* () {
      const observed = yield* read([candidateBranch, missingBranch]);
      expect(observed.base).toBe(pinnedBase);
      expect([...observed.candidates]).toEqual([
        [candidateBranch, candidate],
        [missingBranch, null],
      ]);
      const paths = provider.requests.map(({ path }) => path);
      expect(paths.slice(0, 4)).toEqual([
        jwtPath,
        issuePath,
        scopePath,
        basePath,
      ]);
      expect(paths).toContain(comparePath);
      expect(paths.slice(-3)).toEqual([scopePath, basePath, revokePath]);
      expect(provider.requests.at(-1)?.method).toBe("DELETE");
    }).pipe(Effect.provide(Layer.merge(provider.layer, TestClock.layer()))),
  );
});

test("refuses an installation owner mismatch before minting an access token", () => {
  const provider = fixture(({ path }, normal) =>
    Effect.succeed(
      path === jwtPath
        ? {
            status: 200,
            body: { ...installation, account: { id: 33, login: "example" } },
          }
        : normal,
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const error = yield* Effect.flip(read());
      expect(error.reason).toBe("identity");
      expect(provider.requests.map(({ path }) => path)).toEqual([jwtPath]);
    }).pipe(Effect.provide(Layer.merge(provider.layer, TestClock.layer()))),
  );
});

test("revokes a token when GitHub reports access to the wrong repository", () => {
  const provider = fixture(({ path }, normal) =>
    Effect.succeed(
      path === scopePath
        ? {
            status: 200,
            body: {
              total_count: 1,
              repositories: [{ ...scopedRepository, id: 44 }],
            },
          }
        : normal,
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      const error = yield* Effect.flip(read());
      expect(error.reason).toBe("identity");
      expect(provider.requests.map(({ path }) => path)).toEqual([
        jwtPath,
        issuePath,
        scopePath,
        revokePath,
      ]);
    }).pipe(Effect.provide(Layer.merge(provider.layer, TestClock.layer()))),
  );
});

test("revokes a token when GitHub grants write access", () => {
  const provider = fixture(({ path }, normal) =>
    Clock.currentTimeMillis.pipe(
      Effect.map((now) =>
        path === issuePath
          ? {
              status: 201,
              body: {
                token: "ghs_synthetic_1",
                expires_at: new Date(now + 3_600_000).toISOString(),
                permissions: { contents: "write" },
              },
            }
          : normal,
      ),
    ),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* Effect.flip(read())).reason).toBe("refused");
      expect(provider.requests.map(({ path }) => path)).toEqual([
        jwtPath,
        issuePath,
        revokePath,
      ]);
    }).pipe(Effect.provide(Layer.merge(provider.layer, TestClock.layer()))),
  );
});

test("rejects unrelated ancestry and a premature 401 without reminting", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [response, reason] of [
        [
          {
            status: 200,
            body: { ...comparison, merge_base_commit: { sha: latestBase } },
          },
          "ancestry",
        ],
        [{ status: 401 }, "refused"],
      ] as const) {
        const provider = fixture(({ path }, normal) =>
          Effect.succeed(path === comparePath ? response : normal),
        );
        const error = yield* read().pipe(
          Effect.provide(provider.layer),
          Effect.flip,
        );
        expect(error.reason).toBe(reason);
        const paths = provider.requests.map(({ path }) => path);
        expect(paths.filter((path) => path === issuePath)).toHaveLength(1);
        expect(paths.at(-1)).toBe(revokePath);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("reports a possibly issued token if the grant cannot be recovered", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const response of [
        { status: 201, body: {} },
        { status: 200 },
        { status: 502 },
      ]) {
        let flagged = false;
        const provider = fixture(({ path }, normal) =>
          Effect.succeed(path === issuePath ? response : normal),
        );
        const failure = yield* read().pipe(
          Effect.provide(provider.layer),
          Effect.provideService(
            CleanupFailed,
            Effect.sync(() => {
              flagged = true;
            }),
          ),
          Effect.flip,
        );
        expect(failure.reason).toBe("unconfirmed-mint");
        expect(flagged).toBe(true);
        expect(provider.requests.map(({ path }) => path)).toEqual([
          jwtPath,
          issuePath,
        ]);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a signal during a stalled token request waits for the deadline and reports uncertainty", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      let flagged = false;
      const provider = fixture(({ path }, normal) =>
        path === issuePath
          ? Deferred.succeed(started, undefined).pipe(
              Effect.andThen(Effect.never),
            )
          : Effect.succeed(normal),
      );
      const worker = yield* read().pipe(
        Effect.provide(provider.layer),
        Effect.provideService(
          CleanupFailed,
          Effect.sync(() => {
            flagged = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      const stop = yield* Fiber.interrupt(worker).pipe(Effect.forkChild);
      yield* TestClock.adjust("11 seconds");
      yield* Fiber.join(stop);
      expect(flagged).toBe(true);
      expect(provider.requests.map(({ path }) => path)).toEqual([
        jwtPath,
        issuePath,
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

function expiringLease(status?: number) {
  let first = true;
  return fixture(({ path }, normal) =>
    Effect.gen(function* () {
      if (path === basePath && first) {
        first = false;
        yield* TestClock.adjust("2 seconds");
        if (status !== undefined) return { status };
      }
      if (path !== issuePath || !first) return normal;
      const now = yield* Clock.currentTimeMillis;
      return {
        status: 201,
        body: {
          token: "ghs_synthetic_1",
          expires_at: DateTime.formatIso(DateTime.makeUnsafe(now + 1_000)),
          permissions: { contents: "read", metadata: "read" },
        },
      };
    }),
  );
}

test("a refusal as the grant expires never triggers another mint", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const status of [429, 403, 401]) {
        const provider = expiringLease(status);
        const error = yield* read().pipe(
          Effect.provide(provider.layer),
          Effect.flip,
        );
        expect(error.reason).toBe(status === 429 ? "rate-limit" : "refused");
        expect(provider.requests.map(({ path }) => path)).toEqual([
          jwtPath,
          issuePath,
          scopePath,
          basePath,
          revokePath,
        ]);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("renews an expired grant once and re-reads the base and candidate", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = expiringLease();
      const result = yield* read().pipe(Effect.provide(provider.layer));
      expect(result.candidates.get(candidateBranch)).toBe(candidate);
      expect(provider.requests.map(({ path }) => path)).toEqual([
        jwtPath,
        issuePath,
        scopePath,
        basePath,
        revokePath,
        jwtPath,
        issuePath,
        scopePath,
        basePath,
        candidatePath,
        comparePath,
        basePath,
        revokePath,
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("reports drift without using candidate heads when the base moves", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const driftAt of [1, 2]) {
        let baseReads = 0;
        const provider = fixture(({ path }, normal) =>
          Effect.sync(() => {
            if (path !== basePath || ++baseReads < driftAt) return normal;
            return {
              status: 200,
              body: { name: baseBranch, commit: { sha: latestBase } },
            };
          }),
        );
        const result = yield* read().pipe(Effect.provide(provider.layer));
        expect(result.base).toBe(latestBase);
        expect(result.candidates.size).toBe(0);
        expect(provider.requests.some(({ path }) => path === comparePath)).toBe(
          driftAt === 2,
        );
        expect(provider.requests.at(-1)?.path).toBe(revokePath);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("waits for pending mint and revocation when interrupted", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const mintStarted = yield* Deferred.make<void>();
      const mintResult = yield* Deferred.make<void>();
      const revokeStarted = yield* Deferred.make<void>();
      const revokeResult = yield* Deferred.make<void>();
      const provider = fixture(({ path }, normal) => {
        if (path === issuePath)
          return Deferred.succeed(mintStarted, undefined).pipe(
            Effect.andThen(Deferred.await(mintResult)),
            Effect.as(normal),
          );
        if (path === revokePath)
          return Deferred.succeed(revokeStarted, undefined).pipe(
            Effect.andThen(Deferred.await(revokeResult)),
            Effect.as(normal),
          );
        return Effect.succeed(normal);
      });
      const worker = yield* read().pipe(
        Effect.provide(provider.layer),
        Effect.forkChild,
      );
      yield* Deferred.await(mintStarted);
      const interruptedMint = yield* Fiber.interrupt(worker).pipe(
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(mintResult, undefined);
      yield* Deferred.await(revokeStarted);
      const interruptedRevoke = yield* Fiber.interrupt(worker).pipe(
        Effect.forkChild,
      );
      yield* Effect.yieldNow;
      yield* Deferred.succeed(revokeResult, undefined);
      yield* Fiber.join(interruptedMint);
      yield* Fiber.join(interruptedRevoke);
      const outcome = yield* Fiber.await(worker);
      expect(
        Exit.isFailure(outcome) && Cause.hasInterruptsOnly(outcome.cause),
      ).toBe(true);
      expect(provider.requests.map(({ path }) => path)).toEqual([
        jwtPath,
        issuePath,
        revokePath,
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("revokes an interrupted consumer and signals unconfirmed cleanup", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const provider = fixture(({ path }, normal) =>
        Effect.succeed(path === revokePath ? { status: 503 } : normal),
      );

      const started = yield* Deferred.make<void>();
      let flagged = false;
      const worker = yield* GithubApp.pipe(
        Effect.flatMap((app) =>
          app.withToken(connection, (token) =>
            Effect.gen(function* () {
              expect(Redacted.value(token)).toBe("ghs_synthetic_1");
              yield* Deferred.succeed(started, undefined);
              return yield* Effect.never;
            }),
          ),
        ),
        Effect.provide(provider.layer),
        Effect.provideService(
          CleanupFailed,
          Effect.sync(() => {
            flagged = true;
          }),
        ),
        Effect.forkChild,
      );
      yield* Deferred.await(started);
      yield* Fiber.interrupt(worker);
      const outcome = yield* Fiber.await(worker);
      expect(
        Exit.isFailure(outcome) && Cause.hasInterrupts(outcome.cause),
      ).toBe(true);
      expect(provider.requests.at(-1)?.path).toBe(revokePath);
      expect(flagged).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("the live HTTP layer keeps authentication on GitHub and refuses redirects", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const requests: { url: string; init?: RequestInit }[] = [];
      const fetchBoundary: typeof fetch = Object.assign(
        (url: string | URL | Request, init?: RequestInit) => {
          requests.push({
            url:
              typeof url === "string"
                ? url
                : url instanceof URL
                  ? url.href
                  : url.url,
            ...(init === undefined ? {} : { init }),
          });
          return Promise.resolve(
            new Response(null, {
              status: 301,
              headers: { Location: "https://example.invalid/elsewhere" },
            }),
          );
        },
        { preconnect: () => undefined },
      );
      const client = yield* GithubAppHttp;
      const result = yield* client
        .send({
          method: "GET",
          path: jwtPath,
          credential: Redacted.make("ghs_synthetic"),
        })
        .pipe(Effect.provideService(FetchHttpClient.Fetch, fetchBoundary));
      expect(result.status).toBe(301);
      expect(requests).toHaveLength(1);
      expect(requests[0]?.url).toBe(`https://api.github.com${jwtPath}`);
      expect(requests[0]?.init?.redirect).toBe("manual");
      expect(requests[0]?.init?.credentials).toBe("omit");
      expect(requests[0]?.init?.cache).toBe("no-store");
      expect(new Headers(requests[0]?.init?.headers).get("Authorization")).toBe(
        "Bearer ghs_synthetic",
      );
    }).pipe(Effect.provide(GithubAppHttp.layer)),
  ));
