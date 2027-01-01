import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { gateway } from "../src/hosts/gateway.ts";
import {
  GithubRepository,
  GithubTransport,
  readGithubSite,
  SiteError,
  type fetchSite,
} from "../src/hosts/github-site.ts";
import {
  bundleDigest,
  encodeImportProposal,
} from "../src/hosts/import-site.ts";
import { Receipt, Recent, Registered } from "../src/hosts/release.ts";
import { Proposal, Revision, ServiceRoot } from "../src/preview-plan/index.ts";
import { authorize, fixture, owner, sign } from "./site-fixture.ts";

const bytes = (text: string) => new TextEncoder().encode(text);
const snapshot = {
  head: Revision.make("a".repeat(40)),
  html: bytes("<script>bad()</script>Hello"),
  css: bytes("body{color:green}"),
};
const form = "repository=example%2Fwelcome&root=site";
const ToolListReply = Schema.Struct({
  result: Schema.Struct({
    tools: Schema.Array(Schema.Struct({ name: Schema.String })),
  }),
});
function setup(
  source: typeof fetchSite = () => Effect.succeed(snapshot),
  binding?: unknown,
) {
  const site = fixture();
  if (binding !== undefined)
    Object.assign(site.env, { GITHUB_IMPORT_TOKEN: binding });
  const worker = gateway(authorize, source);
  const post = (body = form, token = owner, headers = {}) =>
    worker.fetch(
      new Request("https://example.com/p/import", {
        method: "POST",
        body,
        headers: {
          Origin: "https://example.com",
          "Sec-Fetch-Site": "same-origin",
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": String(body.length),
          "Cf-Access-Jwt-Assertion": token,
          ...headers,
        },
      }),
      site.env,
    );
  const rpc = (method: string, params?: unknown, token = owner) =>
    worker.fetch(
      new Request("https://example.com/p/mcp", {
        method: "POST",
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        headers: {
          "Content-Type": "application/json",
          "Cf-Access-Jwt-Assertion": token,
        },
      }),
      site.env,
    );
  const toolNames = async (token: string) => {
    const response = await rpc("tools/list", undefined, token);
    const { result } = Schema.decodeUnknownSync(ToolListReply)(
      await response.json(),
    );
    return result.tools.map((tool) => tool.name);
  };
  const latest = async () => {
    const [receipt] = Schema.decodeUnknownSync(Recent)(
      await (await site.call("/p/receipts")).json(),
    );
    if (!receipt) throw new Error("Missing receipt");
    return receipt;
  };
  return { ...site, post, rpc, toolNames, latest };
}
test("a dashboard import creates one private static preview, with no release or verification", async () => {
  const { post, latest, call, send, values } = setup((repository, root) => {
    expect(repository).toBe(GithubRepository.make("example/welcome"));
    expect(root).toBe(ServiceRoot.make("site"));
    return Effect.succeed(snapshot);
  });
  const reader = await sign("reader");
  const result = await post();
  expect(result.ok).toBe(true);
  const receipt = await latest();
  const path = "/p/" + receipt.key + "/";
  expect(await result.text()).toContain(path);
  expect(receipt.head).toBe(snapshot.head);
  expect((await post()).ok).toBe(true);
  expect(await latest()).toEqual(receipt);
  expect(await (await call("/p/receipts")).json()).toEqual([receipt]);
  for (const file of ["", "styles.css"]) {
    expect((await call(path + file, undefined, "")).status).toBe(403);
  }
  const preview = await call(path, undefined, reader);
  const directives = preview.headers
    .get("content-security-policy")
    ?.split(";")
    .map((directive) => directive.trim());
  expect(directives).toContain("default-src 'none'");
  expect(directives).toContain("form-action 'none'");
  expect(directives).toContain("sandbox allow-same-origin");
  expect(await preview.text()).toBe("<script>bad()</script>Hello");
  expect(await (await call(path + "styles.css")).text()).toBe(
    "body{color:green}",
  );
  const dashboard = await (await call("/p/")).text();
  expect(dashboard).toContain('value="example/welcome"');
  expect(dashboard).toContain('value="site"');
  expect(await (await call("/p/", undefined, reader)).text()).not.toContain(
    'action="/p/import"',
  );
  expect(
    (
      await send({
        action: "promote",
        key: receipt.key,
        candidateHead: receipt.head,
        generation: 0,
        evidence: "0".repeat(64),
      })
    ).status,
  ).toBe(412);
  expect(
    [...values.keys()].some(
      (key) => key.startsWith("verified/") || key === "release",
    ),
  ).toBe(false);
  expect((await call("/")).status).toBe(404);
});

test("the locally generated import proposal can register and promote the original preview", async () => {
  let fetches = 0;
  const { post, latest, send, call, values } = setup(() =>
    Effect.sync(() => {
      fetches++;
      return snapshot;
    }),
  );
  expect((await post(form, await sign(""))).status).toBe(200);
  const receipt = await latest();
  const verifier = await sign("check");
  const generation = 0;
  const candidateHead = Revision.make("b".repeat(40));
  const registration = async (repository: string, root: string) => {
    const encoded = await Effect.runPromise(
      encodeImportProposal({ repository, root }),
    );
    const { changeId, version } = Schema.decodeSync(
      Schema.fromJsonString(Proposal),
    )(encoded);
    return {
      action: "register",
      candidateHead,
      generation,
      receipt: Receipt.make({
        ...receipt,
        changeId,
        version,
        proposalDigest: Receipt.fields.proposalDigest.make(sha(encoded)),
        head: snapshot.head,
        root: ServiceRoot.make(root),
        artifactDigest: bundleDigest(snapshot.html, snapshot.css),
      }),
    };
  };
  for (const [repository, root] of [
    ["example/other", "site"],
    ["example/welcome", "other"],
  ] as const) {
    expect(
      (await send(await registration(repository, root), verifier)).status,
    ).toBe(412);
  }
  expect([...values.keys()].some((key) => key.startsWith("verified/"))).toBe(
    false,
  );
  const exact = await registration(
    "https://github.com/Example/Welcome/",
    "site",
  );
  expect(exact.receipt).toEqual(receipt);
  const registered = await send(exact, verifier);
  expect(registered.status).toBe(200);
  const { evidence } = Schema.decodeUnknownSync(Registered)(
    await registered.json(),
  );
  expect((await call("/")).status).toBe(404);
  const promoted = await send(
    {
      action: "promote",
      key: receipt.key,
      candidateHead,
      evidence,
      generation,
    },
    owner,
  );
  expect(promoted.status).toBe(200);
  expect(await promoted.json()).toMatchObject({
    current: receipt.artifactDigest,
    currentEvidence: evidence,
    generation: 1,
  });
  expect(await (await call("/")).text()).toBe("<script>bad()</script>Hello");
  expect(await (await call("/p/receipts")).json()).toEqual([receipt]);
  expect(fetches).toBe(1);
});

test("MCP creates the same receipt and private preview reused by the dashboard", async () => {
  const { rpc, post, latest, toolNames, call, values } = setup(
    (repository, root) => {
      expect(repository).toBe(GithubRepository.make("example/welcome"));
      expect(root).toBe(ServiceRoot.make("."));
      return Effect.succeed(snapshot);
    },
  );
  const developer = await sign("");
  expect(await toolNames(developer)).toContain("import_preview");
  const published = await rpc(
    "tools/call",
    {
      name: "import_preview",
      arguments: { repository: "https://github.com/Example/WELCOME" },
    },
    developer,
  );
  expect(published.status).toBe(200);
  const receipt = await latest();
  expect(receipt.head).toBe(snapshot.head);
  expect(receipt.root).toBe(ServiceRoot.make("."));
  const path = "/p/" + receipt.key + "/";
  const structuredContent = {
    previews: [
      {
        ...receipt,
        url: "https://example.com" + path,
        nextAction: "review-outcome",
      },
    ],
  };
  expect(await published.json()).toMatchObject({
    result: { structuredContent },
  });
  const dashboard = await post("repository=example/welcome&root=");
  expect(dashboard.status).toBe(200);
  expect(await dashboard.text()).toContain(path);
  expect(await (await call("/p/receipts")).json()).toEqual([receipt]);
  const listed: unknown = await (
    await rpc("tools/call", { name: "list_previews" })
  ).json();
  expect(listed).toMatchObject({ result: { structuredContent } });
  expect((await call(path, undefined, "")).status).toBe(403);
  expect(await (await call(path)).text()).toBe("<script>bad()</script>Hello");
  expect(
    [...values.keys()].filter((key) => key.startsWith("previews/")),
  ).toEqual(["previews/" + receipt.key]);
  expect(
    [...values.keys()].filter((key) => key.startsWith("verified/")),
  ).toEqual([]);
  expect(values.has("release")).toBe(false);
  expect((await call("/")).status).toBe(404);
});

test("MCP hides and refuses import calls without preview publishing rights", async () => {
  let calls = 0;
  const { rpc, toolNames, values } = setup(() => {
    calls++;
    return Effect.succeed(snapshot);
  });
  const command = {
    name: "import_preview",
    arguments: { repository: "example/welcome", root: "site" },
  };
  for (const subject of ["reader", "check", "prod"]) {
    const token = await sign(subject);
    // Only prod holds a separate production Admin grant. None can publish a preview.
    expect(await toolNames(token)).toEqual(
      subject === "prod"
        ? [
            "list_previews",
            "release_handover",
            "release_history",
            "rollback_release",
          ]
        : ["list_previews"],
    );
    const denied: unknown = await (
      await rpc("tools/call", command, token)
    ).json();
    expect(denied).toMatchObject({ error: { code: -32602 } });
  }
  expect((await rpc("tools/call", command, "")).status).toBe(403);
  expect(calls).toBe(0);
  expect(values.size).toBe(0);
});

test("reject unauthorised, cross-origin and invalid requests before contacting GitHub", async () => {
  let calls = 0;
  const { post, rpc, values, call, env } = setup(() => {
    calls++;
    return Effect.succeed(snapshot);
  });
  expect((await call("/p/import")).status).toBe(405);
  for (const token of [
    "",
    await sign("reader"),
    await sign("check"),
    await sign("prod"),
  ]) {
    expect((await post(form, token)).status).toBe(403);
  }
  for (const headers of [
    { Origin: "https://other.example.com" },
    { "Sec-Fetch-Site": "same-site" },
  ]) {
    expect((await post(form, owner, headers)).status).toBe(403);
  }
  for (const body of [
    form + "&repository=example/welcome",
    form + "&root=site",
    form + "&command=x",
    "repository=bad&root=.",
    "repository=example/welcome&root=../site",
    "repository=example/welcome&root=" + "x".repeat(513),
    form.padEnd(5 * 1024 + 1, "&"),
  ]) {
    expect((await post(body)).status).toBe(400);
  }
  expect((await post(form, owner, { "Content-Length": "1" })).status).toBe(400);
  expect(
    (await post(form, owner, { "Content-Type": "text/plain" })).status,
  ).toBe(400);
  for (const root of ["../site", "bad\ufffd", "bad\ud800"]) {
    const invalid = await rpc("tools/call", {
      name: "import_preview",
      arguments: { repository: "example/welcome", root },
    });
    expect(await invalid.json()).toMatchObject({ result: { isError: true } });
  }
  env.ACCESS_POLICY = "{}";
  expect((await post()).status).toBe(403);
  expect(calls).toBe(0);
  expect(values.size).toBe(0);
});
test("identical files in different repositories or roots never share a ticket, and stale assets fail closed", async () => {
  const { post, latest, call, values } = setup();
  await post();
  const first = await latest();
  await post("repository=example/other&root=site");
  const second = await latest();
  await post("repository=example/welcome&root=");
  const third = await latest();
  expect(third.root).toBe(ServiceRoot.make("."));
  expect(new Set([first.key, second.key, third.key]).size).toBe(3);
  expect(
    new Set([first.proposalDigest, second.proposalDigest, third.proposalDigest])
      .size,
  ).toBe(3);
  values.set("previews/" + third.key, JSON.stringify({ ...third, expires: 1 }));
  expect((await call("/p/" + third.key + "/")).status).toBe(410);
  values.set("assets/" + first.artifactDigest, "{}");
  expect((await post()).status).toBe(503);
});
test("a source failure returns client guidance without writing a ticket", async () => {
  const { post, rpc, values } = setup(() =>
    Effect.fail(SiteError.make({ message: "Synthetic source detail." })),
  );
  const response = await post();
  expect(response.status).toBe(422);
  expect(await response.text()).toContain("Synthetic source detail.");
  const agent = await rpc("tools/call", {
    name: "import_preview",
    arguments: { repository: "example/welcome", root: "site" },
  });
  expect(agent.status).toBe(200);
  const reply = await agent.text();
  expect(reply).toContain('"isError":true');
  expect(reply).not.toContain('"structuredContent"');
  expect(reply).not.toContain("Synthetic source detail.");
  expect(reply).not.toContain("<html");
  expect(values.size).toBe(0);
});

test("GitHub refusals have distinct MCP diagnostics and preserve the dashboard error without touching storage", async () => {
  for (const [status, reason] of [
    [429, "github-rate-limit"],
    [403, "github-refused"],
  ] as const) {
    let sourceCalls = 0;
    let storageCalls = 0;
    const { env, post, rpc } = setup((repository, root) =>
      readGithubSite(repository, root).pipe(
        Effect.provideService(GithubTransport, {
          get: () =>
            Effect.sync(() => {
              sourceCalls++;
              return new Response("Private upstream detail", {
                status,
                headers: {
                  "X-Upstream-Detail": "private-upstream-header",
                  ...(status === 429 ? { "Retry-After": "30" } : {}),
                },
              });
            }),
        }),
      ),
    );
    const unexpectedStorage = () => {
      storageCalls++;
      throw new Error("A GitHub refusal must not touch storage");
    };
    env.STORE = {
      get: unexpectedStorage,
      head: unexpectedStorage,
      put: unexpectedStorage,
    };

    const dashboard = await post();
    expect(dashboard.status).toBe(422);
    const page = await dashboard.text();
    expect(page).toContain(
      "GitHub denied or rate-limited the request. Try again later.",
    );
    expect(page).not.toContain("Private upstream detail");
    expect(page).not.toContain(reason);

    const mcp = await rpc("tools/call", {
      name: "import_preview",
      arguments: { repository: "example/welcome", root: "site" },
    });
    expect(mcp.status).toBe(200);
    const reply: unknown = await mcp.json();
    expect(reply).toMatchObject({
      result: { isError: true, _meta: { "laranja/importFailure": reason } },
    });
    expect(mcp.headers.has("X-Upstream-Detail")).toBe(false);
    expect(mcp.headers.has("Retry-After")).toBe(false);
    expect(JSON.stringify(reply)).not.toContain("Private upstream detail");
    expect(JSON.stringify(reply)).not.toContain("private-upstream-header");
    expect(sourceCalls).toBe(2);
    expect(storageCalls).toBe(0);
  }
});

test("refresh follows the new revision, retains the old preview and tolerates a damaged import index", async () => {
  let current = snapshot;
  const { post, latest, call, values } = setup(() => Effect.succeed(current));
  expect((await post()).ok).toBe(true);
  const old = await latest();
  current = {
    ...snapshot,
    head: Revision.make("b".repeat(40)),
    html: bytes("New site"),
  };
  expect((await post()).ok).toBe(true);
  const fresh = await latest();
  expect(fresh.key).not.toBe(old.key);
  expect(fresh.head).toBe(current.head);
  expect(fresh.proposalDigest).toBe(old.proposalDigest);
  expect(await (await call("/p/" + fresh.key + "/")).text()).toBe("New site");
  expect(await (await call("/p/" + old.key + "/")).text()).toContain("Hello");
  for (const key of values.keys()) {
    if (key.startsWith("automatic/imports/"))
      values.set(key, "other/repository");
  }
  const page = await (await call("/p/")).text();
  expect(page).toContain(fresh.key);
  expect(page).not.toContain('value="other/repository"');
});

test("an interrupted source write leaves no dashboard entry and retry completes the same reservation", async () => {
  const { post, latest, env, values, call } = setup();
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (path, body, options) => {
    if (path.startsWith("automatic/imports/"))
      throw new Error("storage unavailable");
    return put(path, body, options);
  };
  expect((await post()).status).toBe(503);
  expect(await (await call("/p/receipts")).json()).toEqual([]);
  const tickets = [...values.keys()].filter((path) =>
    path.startsWith("previews/"),
  );
  expect(tickets).toHaveLength(1);
  env.STORE.put = put;
  expect((await post()).ok).toBe(true);
  expect(tickets).toEqual(["previews/" + (await latest()).key]);
});

test("repository aliases reuse a live ticket for unchanged files and record the new revision", async () => {
  let head = snapshot.head;
  const { post, latest } = setup(() => Effect.succeed({ ...snapshot, head }));
  expect((await post()).ok).toBe(true);
  const old = await latest();
  head = Revision.make("b".repeat(40));
  expect(
    (await post("repository=https://github.com/Example/WELCOME&root=site")).ok,
  ).toBe(true);
  expect(await latest()).toEqual({ ...old, head });
});

test("a 512-character site folder survives form encoding without changing case", async () => {
  const root = ServiceRoot.make("Site/" + "森".repeat(507));
  const body = new URLSearchParams({
    repository: "example/welcome",
    root,
  }).toString();
  expect(body.length).toBeGreaterThan(1024);
  const { post, latest } = setup();
  expect((await post(body)).ok).toBe(true);
  expect((await latest()).root).toBe(root);
});

test("an empty stylesheet is served and has a distinct digest from a missing stylesheet", async () => {
  let css: typeof snapshot.css | null = bytes("");
  const { post, latest, call } = setup(() =>
    Effect.succeed({ ...snapshot, css }),
  );
  expect((await post()).ok).toBe(true);
  const empty = await latest();
  const response = await call("/p/" + empty.key + "/styles.css");
  expect(response.status).toBe(200);
  expect(await response.text()).toBe("");
  css = null;
  expect((await post()).ok).toBe(true);
  const missing = await latest();
  expect(missing.artifactDigest).not.toBe(empty.artifactDigest);
  expect((await call("/p/" + missing.key + "/styles.css")).status).toBe(404);
});

test("only authorised imports use the installation GitHub binding, never caller input", async () => {
  const marker = "synthetic-binding-only";
  const observed: unknown[] = [];
  const { post, rpc, values } = setup((_repository, _root, binding) => {
    observed.push(binding);
    return Effect.succeed(snapshot);
  }, marker);
  const params = {
    name: "import_preview",
    arguments: { repository: "example/welcome", root: "site" },
  };
  const reader = await sign("reader");
  expect((await post(form, reader)).status).toBe(403);
  expect(await (await rpc("tools/call", params, reader)).text()).toContain(
    "-32602",
  );
  expect((await post(form + "&token=not-accepted")).status).toBe(400);
  const invalid = await rpc("tools/call", {
    ...params,
    arguments: { ...params.arguments, token: "not-accepted" },
  });
  expect(await invalid.text()).toContain("-32602");
  expect(observed).toEqual([]);
  const dashboard = await post();
  expect(dashboard.status).toBe(200);
  expect(await dashboard.text()).not.toContain(marker);
  const reply = await (await rpc("tools/call", params)).text();
  expect(reply).toContain("structuredContent");
  expect(reply).not.toContain(marker);
  expect(observed).toEqual([marker, marker]);
  for (const [key, value] of values) {
    expect(key).not.toContain(marker);
    expect(value).not.toContain(marker);
  }
});
