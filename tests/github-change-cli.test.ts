import { expect, test } from "bun:test";
import { generateKeyPairSync } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { ConfigProvider, Console, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";
import { jwtVerify } from "jose";

import { githubChangeCommand } from "../src/hosts/github-change-cli.ts";
import { GithubWorkspace } from "../src/hosts/github-change.ts";

const origin = "https://api.github.com";
const repository = "studio/greeting";
const repoPath = "/repos/" + repository;
const installationPath = "GET " + repoPath + "/installation";
const issueToken = "POST /app/installations/20/access_tokens";
const scopedRepositories = "GET /installation/repositories?per_page=2";
const baseBranch = "GET " + repoPath + "/branches/main";
const revoke = "DELETE /installation/token";
const installationToken = "ghs_synthetic_installation";
const base = "a".repeat(40);
const heads = [
  { name: "change/link", sha: "b".repeat(40) },
  { name: "change/guide", sha: "c".repeat(40) },
];
const proposalPath = fileURLToPath(
  new URL("../examples/change.json", import.meta.url),
);
const receiptCodec = Schema.fromJsonString(GithubWorkspace);

function replies(limited: boolean) {
  const routes = new Map<string, () => Response>([
    [
      installationPath,
      () =>
        Response.json({
          id: 20,
          app_id: 10,
          target_id: 30,
          target_type: "Organization",
          account: { id: 30, login: "studio" },
          suspended_at: null,
        }),
    ],
    [
      issueToken,
      () =>
        Response.json(
          {
            token: installationToken,
            expires_at: new Date(Date.now() + 600_000).toISOString(),
            permissions: { contents: "read", metadata: "read" },
          },
          { status: 201 },
        ),
    ],
    [
      scopedRepositories,
      () =>
        Response.json({
          total_count: 1,
          repositories: [{ id: 40, full_name: repository, owner: { id: 30 } }],
        }),
    ],
    [
      baseBranch,
      () =>
        limited
          ? new Response(null, {
              status: 403,
              headers: { "x-ratelimit-remaining": "0" },
            })
          : Response.json({ name: "main", commit: { sha: base } }),
    ],
    [revoke, () => new Response(null, { status: 204 })],
  ]);
  if (!limited)
    for (const { name, sha } of heads) {
      routes.set(`GET ${repoPath}/branches/${encodeURIComponent(name)}`, () =>
        Response.json({ name, commit: { sha } }),
      );
      routes.set(`GET ${repoPath}/compare/${base}...${sha}?per_page=1`, () =>
        Response.json({
          base_commit: { sha: base },
          merge_base_commit: { sha: base },
          status: "ahead",
          ahead_by: 1,
          behind_by: 0,
        }),
      );
    }
  return routes;
}

for (const limited of [false, true]) {
  test(
    limited
      ? "CLI revokes the grant and refuses a rate-limited read"
      : "CLI opens two private GitHub candidates under one read-only grant",
    async () => {
      const { privateKey, publicKey } = generateKeyPairSync("rsa", {
        modulusLength: 2048,
      });
      const pem = privateKey.export({ format: "pem", type: "pkcs1" });
      const dir = mkdtempSync(join(tmpdir(), "laranja-github-cli-"));
      try {
        const planPath = join(dir, "plan.json");
        writeFileSync(
          planPath,
          JSON.stringify({
            base,
            candidates: heads.map(({ name }, index) => ({
              branch: name,
              candidateId: "candidate-" + String(index + 1),
              contributor: "example",
              root: ".",
              specification: "Try " + name,
            })),
          }),
        );
        const routes = replies(limited);
        const calls: {
          route: string;
          url: URL;
          request: Request;
          init: RequestInit | undefined;
          body: string;
        }[] = [];
        const mockFetch = Object.assign(
          async (input: string | URL | Request, init?: RequestInit) => {
            const request = new Request(
              input instanceof Request ? input.url : input.toString(),
              init,
            );
            const url = new URL(request.url);
            const route = request.method + " " + url.pathname + url.search;
            calls.push({
              route,
              url,
              request,
              init,
              body: await request.text(),
            });
            return routes.get(route)?.() ?? new Response(null, { status: 500 });
          },
          { preconnect: () => undefined },
        );
        const output: unknown[] = [];
        const errors: unknown[] = [];
        const logger = await Effect.runPromise(Console.Console);
        const command = githubChangeCommand([
          "open",
          proposalPath,
          planPath,
        ]).pipe(
          Effect.provideService(
            Console.Console,
            new Proxy(logger, {
              get(target, property, receiver): unknown {
                if (property === "log")
                  return (...args: unknown[]) => output.push(...args);
                if (property === "error")
                  return (...args: unknown[]) => errors.push(...args);
                return Reflect.get(target, property, receiver);
              },
            }),
          ),
          Effect.provideService(FetchHttpClient.Fetch, mockFetch),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                LARANJA_GITHUB_CONNECTION: JSON.stringify({
                  scope: { organizationId: "studio", projectId: "greeting" },
                  connection: {
                    appId: 10,
                    installationId: 20,
                    accountId: 30,
                    repositoryId: 40,
                    repository,
                  },
                  baseBranch: "main",
                }),
                LARANJA_GITHUB_APP_PRIVATE_KEY: pem,
                GITHUB_IMPORT_TOKEN: "github_pat_public_import_fixture",
              }),
            ),
          ),
        );
        if (limited) {
          expect(
            (await command.pipe(Effect.flip, Effect.runPromise)).phase,
          ).toBe("github-connection");
          expect(output).toEqual([]);
          expect(errors).toEqual([
            "rate-limit · GitHub rate limited the connected repository request.",
          ]);
        } else {
          await Effect.runPromise(command);
          expect(errors).toEqual([]);
          expect(output).toHaveLength(1);
          const receipt = Schema.encodeSync(GithubWorkspace)(
            Schema.decodeUnknownSync(receiptCodec)(output[0]),
          );
          expect(
            receipt.change.candidates.map((candidate) => [
              candidate.source?.ref,
              candidate.revision,
            ]),
          ).toEqual(heads.map(({ name, sha }) => ["refs/heads/" + name, sha]));
          expect(receipt.history).toEqual([]);
          expect(String(output[0])).not.toContain(installationToken);
        }
        expect(calls.slice(0, 4).map(({ route }) => route)).toEqual([
          installationPath,
          issueToken,
          scopedRepositories,
          baseBranch,
        ]);
        expect(calls.at(-1)?.route).toBe(revoke);
        expect(calls).toHaveLength(routes.size + (limited ? 0 : 1));
        expect(calls.at(-2)?.route).toBe(baseBranch);
        expect(new Set(calls.map(({ route }) => route))).toEqual(
          new Set(routes.keys()),
        );
        const appAuthorization =
          calls[0]?.request.headers.get("authorization") ?? "";
        expect(appAuthorization.startsWith("Bearer ")).toBe(true);
        await jwtVerify(appAuthorization.slice(7), publicKey, {
          algorithms: ["RS256"],
          issuer: "10",
        });
        for (const { route, url, request, init, body } of calls) {
          expect(url.origin).toBe(origin);
          expect(init?.redirect).toBe("manual");
          expect(init?.credentials).toBe("omit");
          expect(init?.cache).toBe("no-store");
          expect(request.headers.get("x-github-api-version")).toBe(
            "2026-03-10",
          );
          expect(request.headers.get("authorization")).toBe(
            route === installationPath || route === issueToken
              ? appAuthorization
              : "Bearer " + installationToken,
          );
          if (route === issueToken) {
            expect(request.headers.get("content-type")).toBe(
              "application/json",
            );
            expect(JSON.parse(body)).toEqual({
              repository_ids: [40],
              permissions: { contents: "read", metadata: "read" },
            });
          } else {
            expect(body).toBe("");
          }
        }
      } finally {
        rmSync(dir, { force: true, recursive: true });
      }
    },
  );
}
