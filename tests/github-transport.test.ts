import { expect, test } from "bun:test";

import { Effect, Layer } from "effect";

import {
  GithubFetch,
  GithubTransport,
  githubTransportLayer,
} from "../src/hosts/github-transport.ts";

const token = ["github", "pat", "installation", "fixture"].join("_");
const repository = "https://api.github.com/repos/example/static-site";

function send(request: Request, binding: unknown, status = 200) {
  const outbound: { url: string; init: RequestInit }[] = [];
  const sender = Layer.succeed(GithubFetch, {
    get: (url, init) =>
      Effect.sync(() => {
        outbound.push({ url, init });
        return new Response(null, {
          status,
          headers: { Location: "https://example.invalid/elsewhere" },
        });
      }),
  });
  const result = Effect.gen(function* () {
    const transport = yield* GithubTransport;
    return yield* transport.get(request);
  }).pipe(Effect.provide(githubTransportLayer(binding, sender)));
  return { outbound, result };
}

test("trusts only the installation credential and sets safe GitHub request options", async () => {
  for (const binding of [undefined, token]) {
    const read = send(
      new Request(repository + "/branches/release%2Fsite", {
        cache: "force-cache",
        credentials: "include",
        redirect: "follow",
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: "Bearer user-supplied",
          Cookie: "session=synthetic",
          "CF-Access-Client-Secret": "unrelated fixture",
          "X-GitHub-Api-Version": "untrusted",
        },
      }),
      binding,
    );
    expect((await Effect.runPromise(read.result)).status).toBe(200);
    expect(read.outbound).toHaveLength(1);
    const request = read.outbound[0];
    const headers = new Headers(request?.init?.headers);
    expect(request?.url).toBe(repository + "/branches/release%2Fsite");
    expect(request?.init.method).toBe("GET");
    expect(request?.init.cache).toBe("no-store");
    expect(request?.init.credentials).toBe("omit");
    expect(request?.init.redirect).toBe("manual");
    expect(headers.get("Accept")).toBe("application/vnd.github+json");
    expect(headers.get("X-GitHub-Api-Version")).toBe("2022-11-28");
    expect(headers.get("Authorization")).toBe(
      binding === undefined ? null : "Bearer " + binding,
    );
    expect(headers.has("Cookie")).toBe(false);
    expect(headers.has("CF-Access-Client-Secret")).toBe(false);
  }
});

test("rejects malformed or broad token types without calling GitHub", async () => {
  for (const binding of [null, "", token + "\n", token + " ", "ghp_fixture"]) {
    const read = send(new Request(repository), binding);
    const problem = await read.result.pipe(Effect.flip, Effect.runPromise);
    expect(problem.message).toBe(
      "GitHub import credentials are misconfigured.",
    );
    expect(read.outbound).toEqual([]);
  }
});

test("rejects requests outside the repository read endpoints before sending the token", async () => {
  for (const request of [
    new Request(
      "https://api.github.com.example.invalid/repos/example/static-site",
    ),
    new Request("http://api.github.com/repos/example/static-site"),
    new Request("https://api.github.com/user"),
    new Request("https://api.github.com/repos/Example/static-site"),
    new Request(repository + "?ref=main"),
    new Request(repository + "#main"),
    new Request(repository + "/issues"),
    new Request(repository + "/git/blobs/not-a-sha"),
    new Request(repository + "/branches/bad%utf8"),
    new Request(repository + "/branches/release%2F..%2F..%2Fissues"),
    new Request(repository, { method: "POST" }),
  ]) {
    const read = send(request, token);
    await read.result.pipe(Effect.flip, Effect.runPromise);
    expect(read.outbound).toEqual([]);
  }
});

test("keeps redirects and refusals as single authenticated requests", async () => {
  for (const status of [301, 401, 403, 429]) {
    const read = send(new Request(repository), token, status);
    expect((await Effect.runPromise(read.result)).status).toBe(status);
    expect(
      read.outbound.map(({ init }) =>
        new Headers(init.headers).get("Authorization"),
      ),
    ).toEqual(["Bearer " + token]);
  }
});
