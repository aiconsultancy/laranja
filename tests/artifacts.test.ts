import { expect, test } from "bun:test";

import {
  type Brand,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";

import {
  ArtifactsClient,
  ArtifactsFetch,
  ArtifactsNamespace,
  ArtifactsRemote,
  ArtifactsRepository,
  ArtifactsRepositoryId,
  ArtifactsRepositoryName,
  ArtifactsTokenId,
} from "../src/hosts/artifacts.ts";
import { account } from "../src/hosts/cloud.ts";
import { Revision } from "../src/preview-plan/index.ts";

type Branded<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Client = typeof ArtifactsClient.Service;
export type ArtifactsArchitecture = [
  Branded<"ArtifactsNamespace", ArtifactsNamespace>,
  Branded<"ArtifactsRepositoryName", Parameters<Client["describe"]>[0]>,
  Branded<"ArtifactsRepositoryId", ArtifactsRepository["id"]>,
  Branded<"ArtifactsRemote", ArtifactsRepository["remote"]>,
  Branded<"ArtifactsTokenId", Parameters<Client["revoke"]>[0]>,
  Branded<"Revision", Parameters<Client["fork"]>[2]>,
];

const accountId = account.make("a".repeat(32));
const namespace = ArtifactsNamespace.make("workspace");
const apiCredential = "synthetic-api-credential";
const config = { accountId, namespace, apiToken: Redacted.make(apiCredential) };
const endpoint = `https://api.cloudflare.com/client/v4/accounts/${accountId}/artifacts/namespaces/${namespace}`;
const origin = `https://${accountId}.artifacts.cloudflare.net`;
const revision = Revision.make("b".repeat(40));
const advanced = Revision.make("c".repeat(40));
const candidate = ArtifactsRepositoryName.make("candidate");
const repo = (name: string) =>
  Schema.decodeSync(ArtifactsRepository)({
    name,
    id: `repo_${name}`,
    remote: `${origin}/git/${namespace}/${name}.git`,
  });
const baseRepo = repo("base");
const candidateRepo = repo(candidate);
const bootstrapId = ArtifactsTokenId.make("1234567890abcdef");
const grantId = ArtifactsTokenId.make("1234567890abcde0");

function mockProvider(
  answer: (
    path: string,
    init: RequestInit,
  ) => { status: number; body: unknown },
) {
  const calls: { path: string; init: RequestInit }[] = [];
  const sender = Layer.succeed(ArtifactsFetch, {
    send: (url, init) =>
      Effect.sync(() => {
        expect(url.startsWith(endpoint + "/")).toBe(true);
        expect(init.redirect).toBe("error");
        expect(init.credentials).toBe("omit");
        expect(init.cache).toBe("no-store");
        expect(new Headers(init.headers).get("Authorization")).toBe(
          `Bearer ${apiCredential}`,
        );
        const path = url.slice(endpoint.length);
        calls.push({ path, init });
        return answer(path, init);
      }),
  });
  return { calls, layer: ArtifactsClient.layer(config, sender) };
}

const success = (result: unknown) => ({
  status: 200,
  body: { success: true, result },
});
const refs = (hash: string | null) =>
  success({ head: { target: "refs/heads/main", hash }, refs: [] });

function forkFixture(
  forkRevision: typeof Revision.Type | null,
  baseRevision: typeof Revision.Type | null = revision,
) {
  return mockProvider((path, init) => {
    switch (path) {
      case "/repos/base":
        return success(baseRepo);
      case "/repos/base/refs?limit=1":
        return refs(baseRevision);
      case "/repos/base/fork":
        expect(init.method).toBe("POST");
        expect(init.body).toBe(
          JSON.stringify({
            name: candidate,
            default_branch_only: true,
            read_only: false,
          }),
        );
        return success({
          ...candidateRepo,
          token: "discarded-bootstrap-credential",
        });
      case "/repos/candidate":
        return success(candidateRepo);
      case "/repos/candidate/refs?limit=1":
        return refs(forkRevision);
      case "/repos/candidate/tokens?state=active&per_page=2":
        return success([{ id: bootstrapId, scope: "write", state: "active" }]);
      case `/tokens/${bootstrapId}`:
        expect(init.method).toBe("DELETE");
        return success({ id: bootstrapId });
      default:
        throw new Error(`Unexpected request ${path}`);
    }
  });
}

test("decodes Artifacts aliases and rejects hostile path segments and Git remotes", () => {
  const decode = Schema.decodeUnknownSync(ArtifactsRepository);
  expect(Schema.encodeSync(ArtifactsRepository)(decode(candidateRepo))).toEqual(
    candidateRepo,
  );
  for (const name of ["..", "a/b", "a%2fb", "a\n", ".hidden"])
    expect(Schema.is(ArtifactsRepositoryName)(name)).toBe(false);
  for (const name of ["x", "end-", "../escaped"])
    expect(Schema.is(ArtifactsNamespace)(name)).toBe(false);
  for (const remote of [
    `${candidateRepo.remote}?a=b`,
    `${candidateRepo.remote}#main`,
    candidateRepo.remote.replace("https://", "https://someone@"),
    candidateRepo.remote.replace(".net/", ".net.evil.invalid/"),
  ])
    expect(Schema.is(ArtifactsRemote)(remote)).toBe(false);
  expect(Schema.is(ArtifactsRepositoryId)("repo_candidate")).toBe(true);
  expect(Schema.is(ArtifactsTokenId)("repo_candidate")).toBe(false);
});

test("forks the verified base, revokes the initial grant and returns only verified metadata", async () => {
  const provider = forkFixture(revision);
  const actual = await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    return yield* client.fork(baseRepo, candidate, revision);
  }).pipe(Effect.provide(provider.layer), Effect.runPromise);
  expect(actual).toEqual(candidateRepo);
  expect(provider.calls.map(({ path }) => path)).toEqual([
    "/repos/base",
    "/repos/base/refs?limit=1",
    "/repos/base",
    "/repos/base/fork",
    "/repos/candidate",
    "/repos/candidate/tokens?state=active&per_page=2",
    "/repos/candidate",
    `/tokens/${bootstrapId}`,
    "/repos/candidate",
    "/repos/candidate/refs?limit=1",
    "/repos/candidate",
  ]);
});

test("rejects a stale base before writes and a fork racing a base push after initial revocation", async () => {
  for (const outcome of [
    { provider: forkFixture(revision, advanced), wrote: false },
    { provider: forkFixture(revision, null), wrote: false },
    { provider: forkFixture(advanced), wrote: true },
    { provider: forkFixture(null), wrote: true },
  ]) {
    const { provider, wrote } = outcome;
    const problem = await Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* client.fork(baseRepo, candidate, revision);
    }).pipe(Effect.flip, Effect.provide(provider.layer), Effect.runPromise);
    expect(provider.calls.some(({ init }) => init.method === "POST")).toBe(
      wrote,
    );
    if (wrote) {
      expect(problem.repository).toEqual(candidateRepo);
      expect(
        provider.calls.some(({ path }) => path === `/tokens/${bootstrapId}`),
      ).toBe(true);
    } else {
      expect(problem.repository).toBeUndefined();
    }
    expect(problem.operation).toBe("fork");
  }
});

test("reads fresh HEAD and refuses a repository replaced during the ref read", async () => {
  let repoReads = 0;
  let hash = revision;
  const provider = mockProvider((path) => {
    if (path === "/repos/candidate/refs?limit=1") return refs(hash);
    repoReads++;
    return success(
      repoReads < 6 ? candidateRepo : { ...candidateRepo, id: "repo_replaced" },
    );
  });
  await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    expect(yield* client.head(candidateRepo)).toBe(revision);
    hash = advanced;
    expect(yield* client.head(candidateRepo)).toBe(advanced);
    const problem = yield* Effect.flip(client.head(candidateRepo));
    expect(problem.message).toMatch("identity changed");
  }).pipe(Effect.provide(provider.layer), Effect.runPromise);
});

test("issues a short-lived repository-scoped read or write token, keeping plaintext redacted", async () => {
  const secret = "synthetic-token?expires=900";
  for (const scope of ["read", "write"] as const) {
    const provider = mockProvider((path, init) => {
      if (path === "/repos/candidate") return success(candidateRepo);
      expect(path).toBe("/tokens");
      expect(init.method).toBe("POST");
      expect(init.body).toBe(
        JSON.stringify({ repo: candidate, scope, ttl: 900 }),
      );
      return success({
        id: grantId,
        plaintext: secret,
        scope,
        expires_at: "1970-01-01T00:15:00Z",
      });
    });
    const grant = await Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* client.token(candidateRepo, scope);
    }).pipe(
      Effect.provide(Layer.merge(provider.layer, TestClock.layer())),
      Effect.runPromise,
    );
    expect(grant.id).toBe(grantId);
    expect(Redacted.value(grant.plaintext)).toBe(secret);
    expect(JSON.stringify(grant)).not.toContain(secret);
  }
});

test("revokes a mint with unexpected scope or malformed credentials when its token ID is known", async () => {
  for (const grant of [
    {
      plaintext: "synthetic",
      scope: "write",
      expires_at: "1970-01-01T00:15:00Z",
    },
    { plaintext: "synthetic", scope: "read", expires_at: "bad-expiry" },
    {
      plaintext: "unsafe\nvalue",
      scope: "read",
      expires_at: "1970-01-01T00:15:00Z",
    },
    {
      plaintext: "synthetic",
      scope: "read",
      expires_at: "1970-01-01T00:30:00Z",
    },
  ]) {
    const provider = mockProvider((path, init) => {
      if (path === "/repos/candidate") return success(candidateRepo);
      if (path === "/tokens") return success({ id: grantId, ...grant });
      expect(init.method).toBe("DELETE");
      expect(path).toBe(`/tokens/${grantId}`);
      return success({ id: grantId });
    });
    const failure = await Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* Effect.flip(client.token(candidateRepo, "read"));
    }).pipe(
      Effect.provide(Layer.merge(provider.layer, TestClock.layer())),
      Effect.runPromise,
    );
    expect(failure.message).toMatch("unexpected scope or expiry");
    expect(String(failure)).not.toContain(grant.plaintext);
    expect(provider.calls.at(-1)?.path).toBe(`/tokens/${grantId}`);
  }
});

test("refuses an unsafe API credential before making requests", async () => {
  const sender = Layer.succeed(ArtifactsFetch, {
    send: () => Effect.die("Unexpected request"),
  });
  const unsafe = "synthetic\nunsafe";
  const bad = ArtifactsClient.layer(
    { ...config, apiToken: Redacted.make(unsafe) },
    sender,
  );
  const failure = await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    return yield* client.describe(candidate);
  }).pipe(Effect.provide(bad), Effect.flip, Effect.runPromise);
  expect(failure.operation).toBe("configure");
  expect(String(failure)).not.toContain(unsafe);
});

test("retries revocation during documented token index propagation", async () => {
  let attempts = 0;
  const provider = mockProvider((path, init) => {
    expect(path).toBe(`/tokens/${grantId}`);
    expect(init.method).toBe("DELETE");
    attempts++;
    return attempts < 3
      ? { status: 404, body: undefined }
      : success({ id: grantId });
  });
  await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    const revocation = yield* Effect.forkChild(client.revoke(grantId));
    yield* TestClock.adjust("2 seconds");
    yield* Fiber.join(revocation);
  }).pipe(
    Effect.provide(Layer.merge(provider.layer, TestClock.layer())),
    Effect.runPromise,
  );
  expect(attempts).toBe(3);
});

test("rejects redirects, mismatched origins and malformed responses without exposing provider messages", async () => {
  const secret = "synthetic-upstream-message";
  for (const reply of [
    { status: 302, body: { url: "https://evil.invalid", message: secret } },
    success({
      ...candidateRepo,
      remote: candidateRepo.remote.replace(accountId, "0".repeat(32)),
    }),
    success({
      ...candidateRepo,
      remote: candidateRepo.remote.replace("workspace", "other"),
    }),
    { status: 200, body: { success: false, messages: [secret] } },
  ]) {
    const provider = mockProvider(() => reply);
    const problem = await Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* Effect.flip(client.describe(candidate));
    }).pipe(Effect.provide(provider.layer), Effect.runPromise);
    expect(provider.calls).toHaveLength(1);
    expect(String(problem)).not.toContain(secret);
  }
});

test("returns null for the verified main branch when HEAD has no commit", async () => {
  const provider = mockProvider((path) =>
    path === "/repos/candidate" ? success(candidateRepo) : refs(null),
  );
  const head = await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    return yield* client.head(candidateRepo);
  }).pipe(Effect.provide(provider.layer), Effect.runPromise);
  expect(head).toBeNull();
  expect(provider.calls.map(({ path }) => path)).toEqual([
    "/repos/candidate",
    "/repos/candidate/refs?limit=1",
    "/repos/candidate",
  ]);
});

test("refuses a missing or malformed HEAD hash", async () => {
  for (const result of [
    { head: { target: "refs/heads/main" } },
    { head: { target: "refs/heads/main", hash: "invalid-hash" } },
  ]) {
    const provider = mockProvider((path) =>
      path === "/repos/candidate" ? success(candidateRepo) : success(result),
    );
    const failure = await Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* Effect.flip(client.head(candidateRepo));
    }).pipe(Effect.provide(provider.layer), Effect.runPromise);
    expect(failure.operation).toBe("head");
    expect(failure.message).toMatch("invalid success response");
  }
});

test("refuses HEAD outside the candidate's main branch", async () => {
  const provider = mockProvider((path) =>
    path === "/repos/candidate"
      ? success(candidateRepo)
      : success({ head: { target: "refs/heads/another", hash: revision } }),
  );
  const problem = await Effect.gen(function* () {
    const client = yield* ArtifactsClient;
    return yield* Effect.flip(client.head(candidateRepo));
  }).pipe(Effect.provide(provider.layer), Effect.runPromise);
  expect(problem.message).toMatch("HEAD must point to refs/heads/main");
});

test("propagates interruption during a provider request", () =>
  Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    const stopped = yield* Deferred.make<void>();
    const sender = Layer.succeed(ArtifactsFetch, {
      send: () =>
        Deferred.succeed(started, undefined).pipe(
          Effect.andThen(Effect.never),
          Effect.onInterrupt(() => Deferred.succeed(stopped, undefined)),
        ),
    });
    const reading = yield* Effect.gen(function* () {
      const client = yield* ArtifactsClient;
      return yield* client.describe(candidate);
    }).pipe(
      Effect.provide(ArtifactsClient.layer(config, sender)),
      Effect.forkChild,
    );
    yield* Deferred.await(started);
    yield* Fiber.interrupt(reading);
    expect(yield* Deferred.isDone(stopped)).toBe(true);
  }).pipe(Effect.runPromise));
