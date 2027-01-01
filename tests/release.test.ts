import { expect, test } from "bun:test";

import { type Brand, Schema } from "effect";
import { generateKeyPair, SignJWT } from "jose";

import { Policy } from "../src/hosts/access.ts";
import { sha } from "../src/hosts/build.ts";
import { State, Ticket, EvidenceId } from "../src/hosts/release.ts";
import {
  fixture,
  sign,
  issuer,
  audience,
  owner,
  worker,
  policy,
} from "./site-fixture.ts";
type Has<T extends string, V extends Brand.Brand<T>> = V;
export type Contract = [
  Has<"EvidenceId", typeof EvidenceId.Type>,
  Has<"TeamId", (typeof Policy.Type.members)[number]["team"]>,
  Has<"PrincipalId", (typeof Policy.Type.members)[number]["principal"]>,
  Has<"AccessIssuer", typeof Policy.Type.issuer>,
  Has<"AccessAudience", typeof Policy.Type.audience>,
  Has<"ReleaseGeneration", typeof State.Type.generation>,
  Has<"ArtifactDigest", NonNullable<typeof State.Type.current>>,
  Has<"PreviewKey", typeof Ticket.Type.key>,
  Has<"PreviewExpiry", typeof Ticket.Type.expires>,
];
test("persistent snapshots, racing promotions and rollback", async () => {
  const { verified, call, send, values } = fixture();
  const a = await verified("first", 0);
  expect((await call("/")).status).toBe(404);
  expect((await send(a.promote)).status).toBe(200);
  expect((await send(a.promote)).status).toBe(409);
  const b = await verified("second", 1);
  const results = await Promise.all([send(b.promote), send(b.promote)]);
  expect(results.map((r) => r.status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect(await (await call("/")).text()).toBe("second");
  expect(await (await call("/p/" + a.key + "/")).text()).toBe("first");
  values.delete("previews/" + a.key);
  expect((await send({ ...a.promote, generation: 2 })).status).toBe(412);
  const result = await send({ action: "rollback", generation: 2 });
  expect(Schema.decodeUnknownSync(State)(await result.json()).generation).toBe(
    State.fields.generation.make(3),
  );
  expect(await (await call("/")).text()).toBe("first");
  expect((await send({ action: "rollback", generation: 3 })).status).toBe(409);
});
test("production files and an absent stylesheet identify the serving release, previews never do", async () => {
  const { verified, call, send } = fixture();
  const styled = await verified("welcome", 0, "body {}");
  expect((await send(styled.promote)).status).toBe(200);
  const check = async (
    rows: readonly (readonly [string, number, string | null])[],
  ) => {
    for (const [path, status, generation] of rows) {
      const response = await call(path);
      expect(response.status).toBe(status);
      expect(response.headers.get("X-Laranja-Generation")).toBe(generation);
    }
  };
  await check([
    ["/", 200, "1"],
    ["/styles.css", 200, "1"],
  ]);
  const plain = await verified("intro", 1);
  expect((await send(plain.promote)).status).toBe(200);
  await check([
    ["/", 200, "2"],
    ["/styles.css", 404, "2"],
    ["/p/" + styled.key + "/", 200, null],
    ["/p/" + styled.key + "/styles.css", 200, null],
    ["/p/" + plain.key + "/styles.css", 404, null],
  ]);
});
test("rollback leaves the current release intact if previous bytes are missing", async () => {
  const { verified, send, values, call } = fixture();
  const first = await verified("first", 0);
  expect((await send(first.promote)).status).toBe(200);
  const second = await verified("second", 1);
  expect((await send(second.promote)).status).toBe(200);
  expect(values.delete("assets/" + first.artifactDigest)).toBe(true);
  const before = values.get("release");
  expect((await send({ action: "rollback", generation: 2 })).status).toBe(503);
  expect(values.get("release")).toEqual(before);
  expect(await (await call("/")).text()).toBe("second");
});
test("serving stops on a malformed release pointer or missing files", async () => {
  const { verified, send, values, call } = fixture();
  const live = await verified("live", 0);
  expect((await send(live.promote)).status).toBe(200);
  const pointer = values.get("release");
  if (typeof pointer !== "string") throw new Error("Missing release pointer");
  const next = await verified("next", 1);
  const wrapped = `{"_tag":"PilotWriterFence","version":"r2-v1","pointer":${pointer}}`;
  for (const malformed of ["{}", "\uFEFF" + pointer, pointer + "}", wrapped]) {
    values.set("release", malformed);
    expect((await call("/")).status).toBe(503);
    for (const command of [
      { action: "status" },
      { action: "rollback", generation: 1 },
      next.promote,
    ])
      expect((await send(command)).status).toBe(503);
    expect(values.get("release")).toBe(malformed);
  }
  values.set("release", pointer);
  expect((await call("/")).status).toBe(200);
  values.delete("assets/" + live.artifactDigest);
  expect((await call("/")).status).toBe(503);
});
test("a rollback committed during promotion wins the release write", async () => {
  const { env, verified, call, send } = fixture();
  const first = await verified("first", 0);
  expect((await send(first.promote)).status).toBe(200);
  const second = await verified("second", 1);
  expect((await send(second.promote)).status).toBe(200);
  const candidate = await verified("candidate", 2);

  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (key, body, options) => {
    if (key === "release") {
      env.STORE.put = put;
      await send({ action: "rollback", generation: 2 });
    }
    return put(key, body, options);
  };

  expect((await send(candidate.promote)).status).toBe(409);
  expect(await (await send({ action: "status" })).json()).toEqual({
    generation: 3,
    current: first.artifactDigest,
    currentEvidence: first.promote.evidence,
    previous: null,
  });
  expect(await (await call("/")).text()).toBe("first");
});
test("reject unauthorised, malformed, expired or corrupt releases", async () => {
  const { stage, verified, call, send, values } = fixture();
  expect((await send({ action: "status" }, "wrong")).status).toBe(403);
  expect((await send({ action: "rollback", generation: -1 })).status).toBe(400);
  expect(
    (
      await send({
        action: "preview",
        html: "YQ==",
        css: null,
        artifactDigest: "0".repeat(64),
      })
    ).status,
  ).toBe(400);
  // The digest matches the decoded bytes, but the encoding is not canonical.
  expect(
    (
      await send({
        action: "preview",
        html: "YQ",
        css: null,
        artifactDigest: sha("index.html " + sha("a") + "\n"),
      })
    ).status,
  ).toBe(400);
  expect(values.size).toBe(0);
  const a = await stage("test");
  const path = "/p/" + a.key + "/";
  values.set("previews/" + a.key, JSON.stringify({ ...a, expires: 1 }));
  expect((await call(path)).status).toBe(410);
  const b = await verified("test", 0);
  values.set("assets/" + b.artifactDigest, "{}");
  expect((await send(b.promote)).status).toBe(503);
  expect((await call("/")).status).toBe(404);
});
test("reuse one bundle and fail closed on corruption or expiry", async () => {
  const { stage, verified, values, call, send } = fixture();
  const a = await verified("same", 0);
  const b = await stage("same");
  expect(a.key).not.toBe(b.key);
  expect(
    [...values.keys()].filter((k) => k.startsWith("assets/")),
  ).toHaveLength(1);
  values.set(
    "previews/" + a.key,
    JSON.stringify({ ...a.register.receipt, expires: 1 }),
  );
  expect((await send(a.promote)).status).toBe(410);
  expect((await send({ ...a.promote, key: b.key })).status).toBe(412);
  const slot = [...values.keys()].find((k) => k.startsWith("automatic/"));
  if (!slot) throw new Error("Missing reservation");
  values.set(slot, JSON.stringify({ ...a.register.receipt, expires: 1 }));
  const renewed = await verified("same", 0);
  expect((await send(renewed.promote)).status).toBe(200);
  expect((await call("/styles.css")).status).toBe(404);
  expect((await call("/release")).status).toBe(404);
  values.set(
    "assets/" + b.artifactDigest,
    JSON.stringify({ html: "YQ==", css: null }),
  );
  expect((await call("/")).status).toBe(503);
  expect((await call("/p/" + b.key + "/")).status).toBe(503);
});
test("a link alone cannot read either preview asset, even with the legacy token", async () => {
  const { stage, call } = fixture();
  const a = await stage("private");
  for (const file of ["", "index.html", "styles.css"]) {
    expect((await call("/p/" + a.key + "/" + file, undefined, "")).status).toBe(
      403,
    );
  }
});
test("team grants follow verified people and agents across both environments", async () => {
  const { env, verified, send, call } = fixture();
  const viewer = await sign("reader"),
    agent = await sign(""),
    prod = await sign("prod");
  const a = await verified("private", 0);
  const path = "/p/" + a.key + "/";
  const publish = {
    action: "preview",
    html: "YQ==",
    css: "Yg==",
    artifactDigest: sha(
      "index.html " + sha("a") + "\nstyles.css " + sha("b") + "\n",
    ),
  };
  const promote = a.promote;
  expect((await send(publish, viewer)).status).toBe(403);
  expect((await send({ action: "status" }, viewer)).status).toBe(403);
  expect((await call(path, undefined, viewer)).status).toBe(200);
  const result = await send(publish, agent);
  const b = Schema.decodeUnknownSync(Ticket)(await result.json());
  const css = "/p/" + b.key + "/styles.css";
  expect((await call(css, undefined, "")).status).toBe(403);
  expect(await (await call(css, undefined, agent)).text()).toBe("b");
  expect((await send({ action: "status" }, agent)).status).toBe(200);
  for (const token of [viewer, agent, prod]) {
    expect((await send(promote, token)).status).toBe(403);
  }
  expect((await call("/_release", promote, owner, false)).status).toBe(403);
  expect((await send(promote)).status).toBe(200);
  expect((await send((await verified("second", 1)).promote)).status).toBe(200);
  expect(
    (await send({ action: "rollback", generation: 2 }, agent)).status,
  ).toBe(403);
  expect((await send({ action: "rollback", generation: 2 }, prod)).status).toBe(
    200,
  );
  env.ACCESS_POLICY = JSON.stringify({ ...policy, members: [] });
  expect((await call(path, undefined, viewer)).status).toBe(403);
  expect((await send({ action: "status" })).status).toBe(403);
  expect(await (await call("/", undefined, "")).text()).toBe("private");
});
test("reject invalid policies, forged assertions, other audiences and ambiguous subjects before storage", async () => {
  const { env, call, send } = fixture();
  const path = "/p/" + "0".repeat(32) + "/";
  const wrong = await generateKeyPair("RS256");
  const forged = await new SignJWT({
    sub: "owner",
    email: "owner@example.org",
    iss: issuer,
    aud: audience,
    type: "app",
  })
    .setIssuedAt()
    .setExpirationTime("1h")
    .setProtectedHeader({ alg: "RS256", kid: "test" })
    .sign(wrong.privateKey);
  for (const token of [
    forged,
    await sign("stranger"),
    await sign("owner", { aud: "other" }),
    await sign("owner", { iss: "other" }),
    await sign("owner", { iat: 4000000000 }),
    await sign("owner", { exp: 1 }),
    await sign("owner", { type: "org" }),
    await sign("owner", { common_name: "bot.access" }),
    await sign("", { email: "owner@example.org" }),
  ]) {
    expect((await call(path, undefined, token)).status).toBe(403);
    expect((await send({ action: "status" }, token)).status).toBe(403);
  }
  expect(Schema.encodeSync(Policy)(Schema.decodeSync(Policy)(policy))).toEqual(
    policy,
  );
  for (const bad of [
    {},
    { ...policy, issuer: "http://example.org" },
    { ...policy, grants: policy.grants.concat(policy.grants) },
    { ...policy, unexpected: true },
  ]) {
    env.ACCESS_POLICY = JSON.stringify(bad);
    expect((await call(path)).status).toBe(403);
  }
});
test("automatic delivery reuses one expiring ticket per agreement and artefact under competing retries", async () => {
  const { values, send, call } = fixture();
  const cmd = {
    action: "preview",
    html: "YQ==",
    css: null,
    artifactDigest: sha("index.html " + sha("a") + "\n"),
    submission: "a".repeat(64),
  };
  const deliver = async (body: unknown) => {
    const r = await send(body, await sign(""));
    expect(r.status).toBe(200);
    return Schema.decodeUnknownSync(Ticket)(await r.json());
  };
  const [a, b] = await Promise.all([deliver(cmd), deliver(cmd)]);
  expect(b).toEqual(a);
  expect(await deliver(cmd)).toEqual(a);
  expect(
    [...values.keys()].filter((k) => k.startsWith("previews/")),
  ).toHaveLength(1);
  const reservation = [...values.keys()].find((k) =>
    k.startsWith("automatic/"),
  );
  if (!reservation) throw new Error("Missing reservation");
  // A crash between reserving the URL and writing the serving ticket.
  values.delete("previews/" + a.key);
  expect(await deliver(cmd)).toEqual(a);
  const expired = JSON.stringify({ ...a, expires: 1 });
  values.set(reservation, expired);
  values.set("previews/" + a.key, expired);
  const renewed = await deliver(cmd);
  expect(renewed.key).not.toBe(a.key);
  expect((await call("/p/" + a.key + "/")).status).toBe(410);
  expect((await deliver({ ...cmd, submission: "b".repeat(64) })).key).not.toBe(
    renewed.key,
  );
  expect(
    (
      await deliver({
        ...cmd,
        html: "Yg==",
        artifactDigest: sha("index.html " + sha("b") + "\n"),
      })
    ).key,
  ).not.toBe(renewed.key);
  expect((await send({ ...cmd, submission: "bad" })).status).toBe(400);
  expect((await call("/")).status).toBe(404);
});

test("the private dashboard and MCP share checked receipts, never production authority", async () => {
  const { call, send, values } = fixture();
  const reader = await sign("reader"),
    bot = await sign("");
  const proposalDigest = "c".repeat(64),
    root = "<script>bad</script>";
  const artifactDigest = sha("index.html " + sha("a") + "\n");
  const staged = await send(
    {
      action: "preview",
      html: "YQ==",
      css: null,
      artifactDigest,
      submission: sha(proposalDigest + "\0" + root),
    },
    bot,
  );
  const ticket = Schema.decodeUnknownSync(Ticket)(await staged.json());
  const record = {
    action: "record",
    receipt: {
      ...ticket,
      changeId: "CH-12",
      version: 1,
      proposalDigest,
      head: "1".repeat(40),
      root,
    },
  };
  const rpc = (method: string, params: unknown = {}, token = bot) =>
    call("/p/mcp", { jsonrpc: "2.0", id: 1, method, params }, token);
  const list = () =>
    rpc("tools/call", { name: "list_previews", arguments: {} });
  expect((await call("/p/", undefined, "")).status).toBe(403);
  expect((await rpc("tools/list", {}, "")).status).toBe(403);
  expect((await send(record, reader)).status).toBe(403);
  expect(
    (
      await send(
        { ...record, receipt: { ...record.receipt, root: "other" } },
        bot,
      )
    ).status,
  ).toBe(409);
  expect((await send(record, bot)).status).toBe(200);
  expect((await send(record, bot)).status).toBe(200);
  const page = await call("/p/", undefined, reader);
  expect(page.headers.get("cache-control")).toBe("no-store");
  const html = await page.text();
  expect(html).toContain("CH-12");
  expect(html).toContain("/p/" + ticket.key + "/");
  expect(html).not.toContain("<script>");
  expect(
    await (
      await rpc("initialize", {
        protocolVersion: "2025-11-25",
        capabilities: {},
        clientInfo: { name: "test", version: "1" },
      })
    ).text(),
  ).toContain("protocolVersion");
  expect(await (await rpc("tools/list")).text()).toContain("list_previews");
  expect(await (await rpc("tools/call", { name: "promote" })).text()).toContain(
    "-32602",
  );
  const rows = await (await list()).text();
  expect(rows).toContain("https://example.com/p/" + ticket.key + "/");
  expect(rows).toContain(record.receipt.head);
  expect(values.has("release")).toBe(false);
  expect(
    await (
      await rpc("tools/call", {
        name: "list_previews",
        arguments: { action: "promote" },
      })
    ).text(),
  ).toContain("-32602");
  const submit = (head: string) =>
    send({ action: "record", receipt: { ...record.receipt, head } }, bot);
  const heads = ["2".repeat(40), "3".repeat(40)];
  const responses = await Promise.all(heads.map(submit));
  for (const response of responses)
    expect([200, 409]).toContain(response.status);
  for (const head of heads) expect((await submit(head)).status).toBe(200);
  const updated = await (await list()).text();
  for (const head of heads) expect(updated).toContain(head);
  for (let i = 4; i <= 13; i++)
    expect((await submit(i.toString(16).repeat(40))).status).toBe(200);
  const bounded = await (await list()).text();
  expect(bounded).not.toContain(record.receipt.head);
  expect(bounded).toContain("d".repeat(40));
  values.delete("previews/" + ticket.key);
  expect(await (await list()).text()).not.toContain(ticket.key);
  expect(await (await call("/p/")).text()).not.toContain(ticket.key);
});
test("a fresh installation can enrol its first viewer without granting access to the first visitor", async () => {
  const { env, call, values } = fixture();
  const user = await sign("fresh"),
    path = "/p/identity";
  env.ACCESS_POLICY = "";
  expect((await call(path, undefined, user)).status).toBe(403);
  env.ACCESS_POLICY = JSON.stringify({ ...policy, members: [] });
  expect((await call(path, undefined, "")).status).toBe(403);
  expect(
    (await call(path, undefined, await sign("fresh", { aud: "wrong" }))).status,
  ).toBe(403);
  expect(await (await call(path, undefined, user)).json()).toEqual({
    principal: "user:fresh",
    read: false,
    publish: false,
  });
  expect((await call("/p/", undefined, user)).status).toBe(403);
  expect(
    (
      await call(
        "/p/mcp",
        { jsonrpc: "2.0", method: "tools/list", id: 2 },
        user,
      )
    ).status,
  ).toBe(403);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [{ principal: "user:fresh", team: "review" }],
  });
  expect(await (await call(path, undefined, user)).json()).toEqual({
    principal: "user:fresh",
    read: true,
    publish: false,
  });
  expect(await (await call("/p/", undefined, user)).text()).toContain(
    "No active previews",
  );
  expect(values.size).toBe(0);
});

test("MCP rejects foreign browser origins and invalid transports before storage", async () => {
  const { env } = fixture();
  const request = (origin: string, version = "2025-11-25", body = "{}") =>
    worker.fetch(
      new Request("https://example.com/p/mcp", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": owner,
          origin,
          "MCP-Protocol-Version": version,
          "content-type": "application/json",
          "content-length": String(body.length),
        },
        body,
      }),
      env,
    );
  expect((await request("https://elsewhere.example.org")).status).toBe(403);
  expect(
    (
      await request(
        "https://example.com",
        "bad",
        JSON.stringify({ jsonrpc: "2.0", method: "ping", id: 2 }),
      )
    ).status,
  ).toBe(400);
  expect(
    (await request("https://example.com", undefined, "x".repeat(16385))).status,
  ).toBe(413);
  expect(
    (
      await request(
        "https://example.com",
        undefined,
        JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" }),
      )
    ).status,
  ).toBe(202);
  expect(
    (
      await worker.fetch(
        new Request("https://example.com/p/mcp", {
          method: "POST",
          headers: {
            "Cf-Access-Jwt-Assertion": owner,
            "content-type": "text/plain",
          },
          body: "{}",
        }),
        env,
      )
    ).status,
  ).toBe(415);
  for (const [body, code] of [
    ["{", -32700],
    [JSON.stringify([]), -32600],
    [JSON.stringify({ jsonrpc: "1.0", id: 1, method: "ping" }), -32600],
    [JSON.stringify({ jsonrpc: "2.0", id: 1, method: "unknown" }), -32601],
  ] as const) {
    const reply = await request("https://example.com", undefined, body);
    expect(reply.status).toBe(200);
    expect(await reply.json()).toMatchObject({ error: { code } });
  }
});
test("MCP accepts lengthless JSON but enforces the byte limit and version on notifications", async () => {
  const { env } = fixture();
  const request = (body: string, version = "2025-11-25") =>
    worker.fetch(
      new Request("https://example.com/p/mcp", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": owner,
          "MCP-Protocol-Version": version,
          "content-type": "application/json",
        },
        body,
      }),
      env,
    );
  const notification = JSON.stringify({
    jsonrpc: "2.0",
    method: "notifications/initialized",
  });
  expect((await request(notification)).status).toBe(202);
  expect((await request(notification, "unsupported")).status).toBe(400);
  expect((await request("é".repeat(9000))).status).toBe(413);
  expect(await (await request("{")).text()).toContain("-32700");
});
test("the preview list is private even on a fresh install and uses the dashboard grant", async () => {
  const { env } = fixture();
  const get = (token: string) =>
    worker.fetch(
      new Request("https://example.com/p/receipts", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      env,
    );
  expect((await get("")).status).toBe(403);
  expect((await get(await sign("unassigned"))).status).toBe(403);
  const response = await get(await sign("reader"));
  expect(response.status).toBe(200);
  expect(response.headers.get("cache-control")).toBe("no-store");
  expect(response.headers.get("content-type")).toContain("application/json");
  expect(response.headers.get("x-content-type-options")).toBe("nosniff");
  expect(response.headers.get("cross-origin-resource-policy")).toBe(
    "same-origin",
  );
  expect(await response.json()).toEqual([]);
});
test("lookup reuses only live automatic tickets in the same scope and never writes", async () => {
  const { values, send } = fixture();
  const bot = await sign(""),
    reader = await sign("reader");
  const query = {
    action: "lookup",
    artifactDigest: sha("index.html " + sha("a") + "\n"),
    submission: "a".repeat(64),
  };
  const lookup = async (args = query): Promise<unknown> => {
    const r = await send(args, bot);
    expect(r.status).toBe(200);
    return r.json();
  };
  expect((await send(query, reader)).status).toBe(403);
  expect(await lookup()).toBeNull();
  expect(values.size).toBe(0);
  const publish = { ...query, action: "preview", html: "YQ==", css: null };
  const ticket = Schema.decodeUnknownSync(Ticket)(
    await (await send(publish, bot)).json(),
  );
  const before = [...values.entries()];
  expect(await lookup()).toEqual(ticket);
  expect(await lookup({ ...query, submission: "b".repeat(64) })).toBeNull();
  expect(await lookup({ ...query, artifactDigest: "c".repeat(64) })).toBeNull();
  expect([...values.entries()]).toEqual(before);
  values.delete("assets/" + ticket.artifactDigest);
  expect(await lookup()).toBeNull();
  expect(await (await send(publish, bot)).json()).toEqual(ticket);
  const path = "previews/" + ticket.key;
  values.set(path, JSON.stringify({ ...ticket, expires: 1 }));
  expect((await send(query, bot)).status).toBe(410);
  values.delete(path);
  expect(await lookup()).toBeNull();
  expect(await (await send(publish, bot)).json()).toEqual(ticket);
  const slot = before.find(([key]) => key.startsWith("automatic/"))?.[0];
  if (!slot) throw new Error("Missing reservation");
  values.set(slot, JSON.stringify({ ...ticket, expires: 1 }));
  expect(await lookup()).toBeNull();
  values.set(
    slot,
    JSON.stringify({ ...ticket, artifactDigest: "d".repeat(64) }),
  );
  expect((await send(query, bot)).status).toBe(503);
});

test("the legacy key-only promotion path is closed even for an administrator", async () => {
  const { stage, send, values } = fixture();
  const a = await stage("unreviewed");
  expect(
    (await send({ action: "promote", key: a.key, generation: 0 })).status,
  ).toBe(400);
  expect(values.has("release")).toBe(false);
});

test("only a designated non-admin verifier can register a matching automatic receipt", async () => {
  const { send, verified, values, env } = fixture();
  const a = await verified("one", 0);
  const verifier = await sign("check");
  const before = [...values];
  for (const token of [
    owner,
    await sign("reader"),
    await sign(""),
    await sign("prod"),
  ]) {
    expect((await send(a.register, token)).status).toBe(403);
  }
  expect((await send(a.promote, verifier)).status).toBe(403);
  expect(await (await send(a.register, verifier)).json()).toEqual({
    evidence: a.promote.evidence,
  });
  for (const patch of [
    { root: "other" },
    { head: "f".repeat(40) },
    { version: 2 },
    { artifactDigest: "f".repeat(64) },
  ]) {
    expect(
      (
        await send(
          { ...a.register, receipt: { ...a.register.receipt, ...patch } },
          verifier,
        )
      ).status,
    ).toBe(412);
  }
  expect((await send({ ...a.register, generation: 1 }, verifier)).status).toBe(
    409,
  );
  env.ACCESS_POLICY = JSON.stringify({ ...policy, verifiers: ["user:owner"] });
  expect((await send(a.register)).status).toBe(403);
  expect((await send(a.promote)).status).toBe(403);
  expect([...values]).toEqual(before);
});
test("a verifier who gains production admin can no longer admit a release", async () => {
  const { env, verified, send, call } = fixture();
  const first = await verified("first", 0);
  expect((await send(first.promote)).status).toBe(200);
  const second = await verified("second", 1);
  expect((await send(second.promote)).status).toBe(200);
  const candidate = await verified("candidate", 2);

  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [...policy.members, { principal: "user:check", team: "prod" }],
  });
  expect((await send(candidate.register, await sign("check"))).status).toBe(
    403,
  );
  expect((await send(candidate.promote)).status).toBe(403);
  expect(await (await call("/")).text()).toBe("second");
  expect((await send({ action: "rollback", generation: 2 })).status).toBe(200);
  expect(await (await call("/")).text()).toBe("first");
});
test("evidence cannot be swapped, evicted, edited or replayed across release generations", async () => {
  const { send, verified, values, call } = fixture();
  const a = await verified("first", 0),
    b = await verified("other", 0);
  for (const patch of [
    { candidateHead: b.promote.candidateHead },
    { key: b.key },
    { evidence: b.promote.evidence },
    { evidence: "0".repeat(64) },
  ]) {
    expect((await send({ ...a.promote, ...patch })).status).toBe(412);
  }
  const rows = values.get("receipts");
  if (!rows) throw new Error("missing rows");
  values.set("receipts", "[]");
  expect((await send(a.promote)).status).toBe(412);
  values.set("receipts", rows);
  const path = "verified/" + b.promote.evidence;
  const body = values.get(path);
  if (!body) throw new Error("missing evidence");
  values.set(path, body + " ");
  expect((await send(b.promote)).status).toBe(503);
  values.set(path, body);
  expect(values.has("release")).toBe(false);
  expect((await send(a.promote)).status).toBe(200);
  expect((await send({ ...b.promote, generation: 1 })).status).toBe(412);
  expect(await (await call("/")).text()).toBe("first");
});
test("legacy live bytes stay available but cannot become a rollback target without evidence", async () => {
  const { send, stage, verified, values, call } = fixture();
  const old = await stage("legacy"),
    prior = await stage("older");
  values.set(
    "release",
    JSON.stringify({
      generation: 3,
      current: old.artifactDigest,
      previous: prior.artifactDigest,
    }),
  );
  expect(await (await call("/")).text()).toBe("legacy");
  expect((await send({ action: "rollback", generation: 3 })).status).toBe(409);
  const a = await verified("new", 3);
  const state = Schema.decodeUnknownSync(State)(
    await (await send(a.promote)).json(),
  );
  expect(state.previous).toBeNull();
  expect(state.currentEvidence).toBe(a.promote.evidence);
  const b = await verified("latest", 4);
  expect((await send(b.promote)).status).toBe(200);
  values.delete("verified/" + a.promote.evidence);
  expect((await send({ action: "rollback", generation: 5 })).status).toBe(412);
  expect(await (await call("/")).text()).toBe("latest");
});

test("receipt eviction after admission cannot redirect an in-flight conditional release", async () => {
  const { env, verified, values, send, call } = fixture();
  const a = await verified("admitted", 0);
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (key, body, options) => {
    if (key === "release") values.set("receipts", "[]");
    return put(key, body, options);
  };
  expect((await send(a.promote)).status).toBe(200);
  expect(values.get("receipts")).toBe("[]");
  expect(await (await call("/")).text()).toBe("admitted");
});

test("duplicate receipt rows and a deleted ticket block both registration and promotion at the current generation", async () => {
  const { verified, send, values } = fixture();
  const a = await verified("unique", 0);
  const check = await sign("check");
  const row = a.register.receipt;
  values.set("receipts", JSON.stringify([row, row]));
  expect((await send(a.register, check)).status).toBe(412);
  expect((await send(a.promote)).status).toBe(412);
  values.set("receipts", JSON.stringify([row]));
  values.delete("previews/" + a.key);
  expect((await send(a.register, check)).status).toBe(404);
  expect((await send(a.promote)).status).toBe(404);
  expect(values.has("release")).toBe(false);
});

test("dashboard binds promotion to checked evidence and protects both writes", async () => {
  const { env, verified, call, values, send } = fixture();
  const first = await verified("live", 0);
  await send(first.promote);
  const next = await verified("candidate", 1);
  const reader = await sign("reader");
  const page = async (token = owner) =>
    (await call("/p/", undefined, token)).text();
  const submit = (
    cmd: unknown,
    token = owner,
    origin = "https://example.com",
    site = "same-origin",
    padding = "",
  ) => {
    const body = new URLSearchParams({
      command: JSON.stringify(cmd) + padding,
    }).toString();
    return worker.fetch(
      new Request("https://example.com/p/", {
        method: "POST",
        body,
        headers: {
          Origin: origin,
          "Sec-Fetch-Site": site,
          "Content-Type": "application/x-www-form-urlencoded",
          "Content-Length": String(body.length),
          "Cf-Access-Jwt-Assertion": token,
        },
      }),
      env,
    );
  };
  const initial = await page();
  expect(initial).toContain(next.promote.evidence);
  expect(initial).toContain(next.promote.candidateHead);
  expect(initial).toContain("Confirm promotion");
  expect(await page(reader)).not.toContain("<form");
  expect(await page(reader)).not.toContain(next.promote.evidence);
  expect(await page(await sign("check"))).not.toContain("<form");
  expect((await submit(next.promote, reader)).status).toBe(403);
  expect(
    (await submit(next.promote, owner, "https://other.example.com")).status,
  ).toBe(403);
  expect(
    (await submit(next.promote, owner, "https://example.com", "cross-site"))
      .status,
  ).toBe(403);
  expect((await submit(next.register)).status).toBe(400);
  expect(
    (
      await submit(
        next.promote,
        owner,
        "https://example.com",
        "same-origin",
        " ".repeat(1024),
      )
    ).status,
  ).toBe(400);
  expect((await submit({ ...next.promote, key: first.key })).status).toBe(412);
  const result = await submit(next.promote);
  expect(result.status).toBe(303);
  expect(result.headers.get("location")).toBe("/p/");
  expect((await submit(next.promote)).status).toBe(409);
  expect(await page()).toContain("Confirm rollback");
  const undo = { action: "rollback", generation: 2 };
  expect((await submit(undo, reader)).status).toBe(403);
  expect((await submit(undo)).status).toBe(303);
  expect(await (await call("/")).text()).toBe("live");
  const restored = await page();
  expect(restored).not.toContain("Restore the previous release?");
  expect(restored).toContain("Restore generation 2?");
  const again = await verified("fresh", 3);
  env.ACCESS_POLICY = JSON.stringify({ ...policy, verifiers: [] });
  expect(await page()).not.toContain("Confirm promotion");
  expect((await submit(again.promote)).status).toBe(403);
  expect(values.has("release")).toBe(true);
});

test("one unreadable offer leaves rollback and other promotions available", async () => {
  const { verified, send, call, values } = fixture();
  await send((await verified("one", 0)).promote);
  await send((await verified("two", 1)).promote);
  const broken = await verified("broken", 2);
  const other = await verified("other", 2);
  values.delete("verified/" + broken.promote.evidence);
  const page = await call("/p/");
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Confirm rollback");
  expect(html).toContain("Verification unavailable");
  expect(html).not.toContain(broken.promote.evidence);
  expect(html).toContain(other.promote.evidence);
});
test("simultaneous registration of identical evidence remains idempotent", async () => {
  const { verified, send, env, values } = fixture();
  const a = await verified("one", 0);
  const index = [...values.keys()].find((k) =>
    k.startsWith("automatic/offers/"),
  );
  if (!index) throw new Error("Missing offer");
  values.delete(index);
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (k, v, o) => {
    if (k === index) values.set(k, v);
    return put(k, v, o);
  };
  const response = await send(a.register, await sign("check"));
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({ evidence: a.promote.evidence });
});
