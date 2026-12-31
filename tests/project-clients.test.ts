import { expect, test } from "bun:test";

import { type Brand, DateTime, Schema } from "effect";

import {
  recoveryReader,
  recoveryRefusal,
} from "../src/hosts/environment-contract.ts";
import { PhasePage } from "../src/hosts/environment-events.ts";
import { ConfigPlan } from "../src/hosts/project-config.ts";
import { Generation } from "../src/release/index.ts";
import {
  approval,
  directEnvironmentView,
  environmentSite,
  environmentView,
  platformEnvironmentView,
  platformRelease,
} from "./environment-client-fixture.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { fixture, owner, policy, sign, worker } from "./site-fixture.ts";

const site = () => {
  const site = fixture();
  site.env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "welcome" },
  });
  return site;
};
async function toolNames(
  call: ReturnType<typeof fixture>["call"],
  token: string,
) {
  const response = await call(
    "/p/mcp",
    { id: 1, jsonrpc: "2.0", method: "tools/list" },
    token,
  );
  const page = Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({
        tools: Schema.Array(Schema.Struct({ name: Schema.String })),
      }),
    }),
  )(await response.json());
  return page.result.tools.map((tool) => tool.name);
}

const rpc = (name: string, args: unknown = {}) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const bodyOf = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({ structuredContent: Schema.Unknown }),
  }),
);
const command = (name: string, args: unknown = {}) => ({
  name,
  arguments: args,
});
const edit = {
  expected: 0,
  guidance: "Check <guide> & links",
  warningHours: 3,
};
const browser = (
  fields: Record<string, string>,
  token = owner,
  path = "/p/settings",
) => {
  const body = new URLSearchParams(fields).toString();
  return new Request("https://example.com" + path, {
    method: "POST",
    body,
    headers: {
      "Content-Length": String(body.length),
      "Cf-Access-Jwt-Assertion": token,
      "Content-Type": "application/x-www-form-urlencoded",
      "Sec-Fetch-Site": "same-origin",
      Origin: "https://example.com",
    },
  });
};
test("an admin can plan on the dashboard and apply the exact file through MCP once", async () => {
  const { env, call } = site();
  const admin = await call("/p/settings");
  expect(admin.status).toBe(200);
  expect(await admin.text()).toContain("Review settings");
  const reader = await sign("reader");
  const viewer = await call("/p/settings", undefined, reader);
  expect(await viewer.text()).not.toContain("Review settings");
  const plan = await worker.fetch(
    browser({
      action: "plan",
      expected: "0",
      warningHours: "3",
      guidance: edit.guidance,
    }),
    env,
  );
  const page = await plan.text();
  expect(page).toContain("Check &lt;guide&gt; &amp; links");
  const digest = page.match(/name="digest" value="([a-f0-9]{64})"/)?.[1];
  expect(digest).toBeDefined();
  const args = { ...edit, digest };
  expect(
    (await call("/p/project", command("apply_project_config", args), reader))
      .status,
  ).toBe(403);
  const result = await call("/p/mcp", rpc("apply_project_config", args));
  const applied = bodyOf(await result.json()).result.structuredContent;
  expect(applied).toMatchObject({
    revision: 1,
    guidance: edit.guidance,
    warningHours: 3,
  });
  expect(
    await (await call("/p/project", command("get_project_config"))).json(),
  ).toEqual(applied);
  const schema = bodyOf(
    await (
      await call("/p/mcp", rpc("get_project_config_schema"), reader)
    ).json(),
  ).result.structuredContent;
  expect(schema).toMatchObject({
    origin: "project",
    revision: 1,
    canEdit: false,
    defaults: { guidance: "", warningHours: 2 },
  });
  expect(JSON.stringify(schema)).not.toContain(edit.guidance);
  expect(
    (await call("/p/project", command("apply_project_config", args))).status,
  ).toBe(409);
  expect(
    (
      await call(
        "/p/project",
        command("plan_project_config", { ...edit, role: "Admin" }),
      )
    ).status,
  ).toBe(400);
  expect(
    (await call("/p/project", command("get_project_config"), owner, false))
      .status,
  ).toBe(403);
});
test("public evidence is denied and production observation respects status access", async () => {
  const { call } = site();
  const op = command("get_observation");
  expect((await call("/p/project", op, "")).status).toBe(403);
  expect((await call("/p/project", op, await sign("reader"))).status).toBe(403);
  const result: unknown = await (await call("/p/project", op)).json();
  expect(result).toMatchObject({
    status: "unknown",
    reason: "not-deployed",
    canReport: false,
  });
  expect(
    bodyOf(await (await call("/p/mcp", rpc(op.name))).json()).result
      .structuredContent,
  ).toEqual(result);
  expect(await (await call("/p/settings")).text()).toContain(
    "No production release",
  );
});

test("schema access ends on both clients when the project grant is revoked", async () => {
  const { call, env } = site();
  const token = await sign("reader");
  const name = "get_project_config_schema";
  const cli = () => call("/p/project", command(name), token);
  const mcp = () => call("/p/mcp", rpc(name), token);
  expect((await cli()).status).toBe(200);
  expect(await (await mcp()).json()).toMatchObject({
    result: { structuredContent: { version: 1 } },
  });
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "welcome" },
    members: policy.members.filter(
      (member) => member.principal !== "user:reader",
    ),
  });
  expect((await cli()).status).toBe(403);
  expect((await mcp()).status).toBe(403);
});

test("MCP advertises only the caller's project operations and rejects unexpected inputs", async () => {
  const { call } = site();
  const admin = await toolNames(call, owner);
  expect(admin).toContain("get_project_config_schema");
  expect(
    (await call("/p/project", command("get_project_config_schema"), "")).status,
  ).toBe(403);
  expect(
    await (
      await call(
        "/p/mcp",
        rpc("get_project_config_schema", { projectId: "other" }),
      )
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
  expect(admin).not.toContain("get_environment");
  expect(admin).not.toContain("act_environment");
  expect((await call("/p/environment")).status).toBe(404);
  expect(await (await call("/p/")).text()).not.toContain(
    'href="/p/environment"',
  );
  expect(
    (await call("/p/project", command("act_environment", approval))).status,
  ).toBe(403);
  expect(admin).toContain("apply_project_config");
  expect(admin).toContain("get_observation");
  expect(admin).not.toContain("report_observation");
  expect(admin).toContain("get_outcome");
  expect(admin).toContain("record_outcome");
  expect(admin).toContain("accept_outcome");
  const developer = await toolNames(call, await sign(""));
  expect(developer).toContain("get_outcome");
  expect(developer).toContain("record_outcome");
  expect(developer).not.toContain("accept_outcome");
  const productionAdmin = await toolNames(call, await sign("prod"));
  expect(productionAdmin).toContain("get_outcome");
  expect(productionAdmin).not.toContain("record_outcome");
  expect(productionAdmin).not.toContain("accept_outcome");
  const reader = await toolNames(call, await sign("reader"));
  expect(reader).toContain("get_project_config");
  expect(reader).toContain("get_project_config_schema");
  expect(reader).toContain("watch_change_events");
  expect(reader).not.toContain("apply_project_config");
  expect(reader).not.toContain("get_observation");
  expect(reader).not.toContain("get_outcome");
  expect(reader).not.toContain("record_outcome");
  expect(reader).not.toContain("accept_outcome");
  expect(
    await (
      await call("/p/mcp", rpc("get_project_config", { unexpected: true }))
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
});

test("a broken release read keeps settings available and explains the missing check", async () => {
  const { call, values } = site();
  values.set("release", "broken");
  expect(await (await call("/p/settings")).text()).toContain(
    "Production check unavailable",
  );
  expect(
    await (await call("/p/settings", undefined, await sign("reader"))).text(),
  ).not.toContain("Production check");
});

test("an unreadable preference object leaves the independently authorised watch usable", async () => {
  const { call, values, env } = site();

  const { scope, proposal, proposalDigest } = comparison;
  env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
  const created = await call("/p/change", {
    action: "sync",
    expected: 0,
    change: {
      scope,
      changeId: proposal.changeId,
      proposals: [{ proposal, proposalDigest }],
      legacyImports: [],
      candidates: [candidate],
      evidence: [],
      selections: [],
    },
  });
  expect(created.status).toBe(200);
  const planned = await call(
    "/p/project",
    command("plan_project_config", edit),
  );
  const { apply } = Schema.decodeUnknownSync(
    Schema.Struct({ apply: Schema.Unknown }),
  )(await planned.json());
  expect(
    (await call("/p/project", command("apply_project_config", apply))).status,
  ).toBe(200);
  const key = [...values.keys()].find((name) =>
    name.startsWith("preview-config/"),
  );
  if (!key) throw new Error("Missing gateway settings");
  const schema = command("get_project_config_schema");
  values.set(key, JSON.stringify({ key, owner: "git" }));
  expect((await call("/p/project", schema)).status).toBe(409);
  values.set(key, "damaged");
  expect((await call("/p/project", schema)).status).toBe(503);
  const page = await (
    await call("/p/changes?changeId=" + proposal.changeId)
  ).text();
  expect(page).toContain("Project guidance unavailable");
  expect(page).toContain("Wait for changes");
  expect(page).toContain("Settings and evidence");
});

test("failed browser watches return a useful retry page without cached evidence", async () => {
  const { env } = site();
  env.STORE.get = async () => {
    throw new Error("unavailable");
  };
  const request = browser({ query: JSON.stringify({ changeId: "CH-12" }) });
  const response = await worker.fetch(
    new Request("https://example.com/p/events", {
      method: "POST",
      headers: request.headers,
      body: await request.text(),
    }),
    env,
  );
  expect(response.status).toBe(503);
  expect(await response.text()).toContain('href="/p/changes?changeId=CH-12"');
});

test("MCP advertises only coordinated release tools, validates inputs and returns the shared view", async () => {
  const { call, inputs } = environmentSite();
  const admin = await toolNames(call, owner);
  expect(admin).toContain("get_environment");
  expect(admin).toContain("get_environment_events");
  expect(admin).toContain("act_environment");
  expect(admin).not.toContain("promote_preview");
  expect(admin).not.toContain("rollback_release");
  const reader = await sign("reader");
  const tools = await toolNames(call, reader);
  expect(tools).not.toContain("get_environment");
  expect(tools).not.toContain("get_environment_events");
  expect(tools).not.toContain("act_environment");
  expect((await call("/p/environment", undefined, reader)).status).toBe(403);
  expect(
    await (
      await call("/p/mcp", rpc("act_environment", approval), reader)
    ).json(),
  ).toMatchObject({ error: { code: -32003 } });
  expect(
    await (
      await call(
        "/p/mcp",
        rpc("act_environment", { ...approval, principal: "user:spoof" }),
      )
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
  expect(inputs).toEqual([]);
  const get = await call("/p/mcp", rpc("get_environment"));
  expect(bodyOf(await get.json()).result.structuredContent).toEqual(
    environmentView,
  );
  const post = await call("/p/mcp", rpc("act_environment", approval));
  expect(bodyOf(await post.json()).result.structuredContent).toMatchObject({
    phase: "approved",
    actions: [],
  });
  expect(
    await (await call("/p/mcp", rpc("act_environment", approval))).json(),
  ).toMatchObject({ error: { code: -32009 } });
  expect(inputs).toEqual([{}, approval, approval]);
});

const recoveryBinding = () => ({
  [recoveryReader]: heldWindow({
    currentTimeMillisUnsafe: () => heldGateway.recordedAt,
    monotonicTimeNanosUnsafe: () => 0n,
  }),
});
test("a recovery marker without its isolated binding cannot fall back to pilot operations", async () => {
  const { env, call, values } = site();
  Object.assign(env, recoveryBinding());
  expect((await call("/p/environment")).status).toBe(503);
  Object.assign(env, recoveryBinding());
  expect((await call("/p/mcp", rpc("list_previews"))).status).toBe(503);
  Object.assign(env, recoveryBinding());
  expect((await call("/p/project", command("get_project_config"))).status).toBe(
    503,
  );
  Object.assign(env, recoveryBinding());
  expect((await call("/_release", { action: "status" })).status).toBe(403);
  Object.assign(env, recoveryBinding());
  expect((await call("/")).status).toBe(403);
  expect(values.size).toBe(0);
});

test("recovery allows only the held read even for an administrator with a valid settings edit", async () => {
  const { bindings, call, inputs } = environmentSite();
  const plan = await call("/p/project", command("plan_project_config", edit));
  const { apply } = Schema.decodeUnknownSync(ConfigPlan)(await plan.json());
  const write = command("apply_project_config", apply);
  const admin = { ...bindings };
  Object.assign(bindings, recoveryBinding());
  expect((await call("/p/project", write)).status).toBe(403);
  Object.assign(bindings, recoveryBinding());
  expect(
    await (await call("/p/mcp", rpc(write.name, apply))).json(),
  ).toMatchObject({
    error: { code: -32003 },
  });
  Object.assign(bindings, recoveryBinding());
  expect(await toolNames(call, owner)).toEqual(["get_environment"]);
  for (const name of ["list_previews", "runner_status", "get_project_config"]) {
    Object.assign(bindings, recoveryBinding());
    expect(await (await call("/p/mcp", rpc(name))).json()).toMatchObject({
      error: { code: name === "get_project_config" ? -32003 : -32602 },
    });
  }
  Object.assign(bindings, recoveryBinding());
  const form = () =>
    browser({
      action: "apply",
      expected: String(apply.expected),
      warningHours: String(apply.warningHours),
      guidance: apply.guidance,
      digest: apply.digest,
    });
  expect((await worker.fetch(form(), bindings)).status).toBe(403);
  for (const path of [
    "/p/runner",
    "/p/import",
    "/p/change",
    "/p/",
    "/p/outcome",
    "/p/changes",
    "/_release",
  ]) {
    Object.assign(bindings, recoveryBinding());
    expect((await call(path, {})).status).toBe(403);
  }
  Object.assign(bindings, recoveryBinding());
  expect((await call("/p/identity")).status).toBe(403);
  Object.assign(bindings, recoveryBinding());
  expect((await call("/p/mcp")).status).toBe(403);
  Object.assign(bindings, recoveryBinding());
  expect((await call("/p/project")).status).toBe(403);
  Object.assign(bindings, recoveryBinding(), {
    ENVIRONMENT_SCOPE: "studio/other/production",
  });
  expect((await call("/p/project", command("get_environment"))).status).toBe(
    503,
  );
  expect(inputs).toEqual([]);
  // The exact edit is still available through the independent ordinary binding.
  expect((await worker.fetch(form(), admin)).status).toBe(303);
});

test.each([
  [403, -32003],
  [409, -32009],
  [503, -32603],
] as const)(
  "held dashboard and MCP give independent recovery guidance for %i",
  async (status, code) => {
    const { bindings, call } = environmentSite();
    Object.assign(bindings, recoveryBinding());
    bindings.ENVIRONMENTS = {
      getByName: () => ({
        fetch: () => Promise.resolve(new Response("private", { status })),
      }),
    };
    const page = await call("/p/environment");
    expect(page.status).toBe(status);
    const html = await page.text();
    expect(html).toContain(recoveryRefusal);
    expect(html).not.toContain("Refresh");
    expect(html).not.toContain("private");
    Object.assign(bindings, recoveryBinding());
    expect(
      await (await call("/p/mcp", rpc("get_environment"))).json(),
    ).toMatchObject({ error: { code, message: recoveryRefusal } });
  },
);
const heldHeaders = {
  "Cache-Control": "no-store",
  "Content-Type": "application/json",
};
const heldBytes = JSON.stringify(heldGateway);
test.each([
  ["created", 201, heldBytes],
  ["partial", 206, heldBytes],
  ["redirected", 200, heldBytes],
  ["bom", 200, "\uFEFF" + heldBytes],
  ["duplicate", 200, '{"writes":"open",' + heldBytes.slice(1)],
  ["padding", 200, heldBytes + " "],
  ["malformed", 200, new Uint8Array([0xff])],
  ["oversize", 200, heldBytes + " ".repeat(20000)],
  ["cache", 200, heldBytes],
  ["type", 200, heldBytes],
] as const)(
  "the operator gateway rejects %s at the namespace before projecting a held reply",
  async (fault, status, body) => {
    const { bindings, call } = environmentSite();
    Object.assign(bindings, recoveryBinding());
    bindings.ENVIRONMENTS = {
      getByName: () => ({
        async fetch() {
          const headers = new Headers(heldHeaders);
          if (fault === "cache") headers.delete("Cache-Control");
          if (fault === "type") headers.set("Content-Type", "text/plain");
          const response = new Response(body, { status, headers });
          if (fault === "redirected")
            Object.defineProperty(response, "redirected", { value: true });
          return response;
        },
      }),
    };
    const command = { name: "get_environment", arguments: {} };
    const page = await call("/p/environment");
    expect(page.status).toBe(503);
    expect(await page.text()).not.toContain(heldGateway.incidentEvidence);
    Object.assign(bindings, recoveryBinding());
    expect((await call("/p/project", command)).status).toBe(503);
    Object.assign(bindings, recoveryBinding());
    const response = await call("/p/mcp", rpc("get_environment"));
    expect(await response.json()).toMatchObject({
      error: { code: -32603, message: recoveryRefusal },
    });
  },
);
test.each(["/p/mcp", "/p/project"])(
  "recovery closes before oversized %s input finishes cancelling",
  async (path) => {
    const { bindings } = environmentSite();
    const recovery = recoveryBinding();
    Object.assign(bindings, recovery);
    const cancelling = Promise.withResolvers<void>();
    const finish = Promise.withResolvers<void>();
    let done = false;
    const pending = worker
      .fetch(
        new Request("https://example.com" + path, {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            "Content-Length": "16384",
            "X-Laranja-Command": "1",
            "Cf-Access-Jwt-Assertion": owner,
          },
          body: new ReadableStream<Uint8Array>({
            start(controller) {
              controller.enqueue(new Uint8Array(16385));
            },
            cancel() {
              cancelling.resolve();
              return finish.promise;
            },
          }),
        }),
        bindings,
      )
      .finally(() => {
        done = true;
        cancelling.resolve();
      });
    await cancelling.promise;
    const blocked = !done;
    const active = recovery[recoveryReader].active();
    finish.resolve();
    expect((await pending).status).toBe(path === "/p/mcp" ? 413 : 400);
    expect(blocked).toBe(true);
    expect(active).toBe(false);
  },
);
test("held MCP validates the handshake and rejects malformed envelopes before discovery", async () => {
  const { bindings, call } = environmentSite();
  const recovery = recoveryBinding();
  Object.assign(bindings, recovery);
  const list = { jsonrpc: "2.0", id: 2, method: "tools/list" };
  const initialize = {
    ...list,
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-11-25",
      capabilities: {},
      clientInfo: { name: "local", version: "1" },
    },
  };
  const ack = { jsonrpc: "2.0", method: "notifications/initialized" };
  expect((await call("/p/mcp", initialize)).status).toBe(200);
  expect((await call("/p/mcp", ack)).status).toBe(202);
  expect(recovery[recoveryReader].active()).toBe(true);
  expect(await toolNames(call, owner)).toEqual(["get_environment"]);
  for (const invalid of [
    { ...list, params: null },
    { ...list, params: [] },
    { ...list, params: { cursor: "unknown" } },
    { ...list, id: 1.5 },
    { ...list, extra: true },
    { ...initialize, params: {} },
    { ...list, method: "ping", params: false },
    { ...ack, params: null },
    {
      ...list,
      method: "tools/call",
      params: { name: "get_environment", arguments: null },
    },
  ]) {
    const attempt = recoveryBinding();
    Object.assign(bindings, attempt);
    const reply = await call("/p/mcp", invalid);
    expect(await reply.text()).not.toContain('"result"');
    expect(attempt[recoveryReader].active()).toBe(false);
  }
});

test("held dashboard preserves the full UTC receipt time", async () => {
  const { bindings, call } = environmentSite();
  Object.assign(bindings, recoveryBinding());
  bindings.ENVIRONMENTS = {
    getByName: () => ({
      fetch: () =>
        Promise.resolve(
          Response.json(
            {
              ...heldGateway,
              recordedAt: heldGateway.recordedAt + 123,
            },
            { headers: heldHeaders },
          ),
        ),
    }),
  };
  const page = await call("/p/environment");
  expect(page.status).toBe(200);
  const markup = await page.text();
  expect(markup).toContain("<title>Gateway recovery · Laranja</title>");
  expect(markup).toContain(
    '<time datetime="' +
      DateTime.formatIso(DateTime.makeUnsafe(heldGateway.recordedAt + 123)) +
      '">',
  );
});

test("the private recovery binding rejects mixed reads and dashboard actions before forwarding", async () => {
  const { bindings, call } = environmentSite();
  const command = { name: "get_environment", arguments: {} };
  const calls: string[] = [];
  let reply: unknown = heldGateway;
  bindings.ENVIRONMENTS = {
    getByName: () => ({
      async fetch(request) {
        calls.push(request.url);
        return Response.json(reply, { headers: heldHeaders });
      },
    }),
  };
  expect((await call("/p/project", command)).status).toBe(503);
  Object.assign(bindings, recoveryBinding());
  reply = environmentView;
  expect((await call("/p/project", command)).status).toBe(503);
  reply = heldGateway;
  Object.assign(bindings, recoveryBinding());
  expect((await call("/p/project", command)).status).toBe(200);
  const post = browser(
    { command: JSON.stringify(approval) },
    owner,
    "/p/environment",
  );
  expect((await worker.fetch(post, bindings)).status).toBe(403);
  expect(calls).toEqual(
    Array.from({ length: 3 }, () => "https://coordinator.invalid/_environment"),
  );
});

test("dashboard confirms one exact environment action and reloads the view without replay", async () => {
  const { call, bindings, inputs } = environmentSite();
  const path = "/p/environment";
  expect(await (await call("/p/")).text()).toContain('href="/p/environment"');
  const page = await call(path);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  const content = await page.text();
  expect(content).not.toContain("Platform release");
  expect(content).not.toContain("Tests ·");
  expect(content).toContain("Approve release");
  expect(content).toContain("user:alex");
  expect(content).toContain(approval.planId);
  const value = content
    .match(/name="command" value="([^"]+)"/)?.[1]
    ?.replaceAll("&quot;", '"');
  if (!value) throw new Error("Missing environment command");
  const submit = (command: string) =>
    worker.fetch(browser({ command }, owner, path), bindings);
  const crossSite = browser({ command: value }, owner, path);
  crossSite.headers.set("Origin", "https://other.example.com");
  expect((await worker.fetch(crossSite, bindings)).status).toBe(403);
  expect(
    (await submit(JSON.stringify({ ...approval, actor: "user:spoof" }))).status,
  ).toBe(400);
  const response = await submit(value);
  expect(response.status).toBe(303);
  expect(response.headers.get("Location")).toBe(path);
  expect(inputs).toEqual([{}, approval]);
  const after = await call(path);
  expect(after.headers.get("Content-Security-Policy")).toContain(
    "form-action 'none'",
  );
  const updated = await after.text();
  expect(updated).toContain("Wait for &lt;runner&gt;");
  expect(updated).not.toContain("<form");
  const replay = await submit(value);
  expect(replay.status).toBe(409);
  expect(await replay.text()).toContain("Review the current generation");
});

test("the dashboard shows the paired Worker and runner evidence without offering a platform action", async () => {
  const { call } = environmentSite(platformEnvironmentView);
  const page = await call("/p/environment");
  expect(page.status).toBe(200);
  const html = await page.text();
  const { gateway, runner, fingerprint, approval } = platformRelease;
  if (!runner.digest) throw new Error("Missing activated runner digest");
  expect(html).toContain("Platform release");
  expect(html).toContain("Worker · observed");
  expect(html).toContain("Runner · activated");
  expect(html).toContain("2026-12-18T14:21:05.000Z");
  for (const value of [
    gateway.version,
    gateway.digest,
    runner.digest,
    fingerprint,
    approval,
  ])
    expect(html).toContain(value);
  expect(html).not.toContain("<form");
  expect(
    await (await call("/p/project", command("get_environment"))).json(),
  ).toEqual(platformEnvironmentView);
  const get = await call("/p/mcp", rpc("get_environment"));
  expect(bodyOf(await get.json()).result.structuredContent).toEqual(
    platformEnvironmentView,
  );
});

test("unknown platform observations do not imply a running binary", async () => {
  const { call } = environmentSite({
    ...platformEnvironmentView,
    platform: {
      ...platformRelease,
      gateway: { ...platformRelease.gateway, phase: "unknown" },
      runner: { id: platformRelease.runner.id, phase: "unknown", digest: null },
    },
  });
  const html = await (await call("/p/environment")).text();
  expect(html).toContain("Worker · unknown");
  expect(html).toContain("Runner · unknown");
  expect(html).not.toContain("Runner · activated");
  expect(html).not.toContain("Runner SHA-256");
});

test("a private plan in the platform projection is rejected without echoing its contents", async () => {
  const privatePlan = "private-plan-fixture";
  const platform = { ...platformRelease, plan: privatePlan };
  const { call } = environmentSite({ ...platformEnvironmentView, platform });
  const page = await call("/p/environment");
  expect(page.status).toBe(503);
  expect(await page.text()).not.toContain(privatePlan);
  const cli = await call("/p/project", command("get_environment"));
  expect(cli.status).toBe(503);
  expect(await cli.text()).not.toContain(privatePlan);
  const error = await (await call("/p/mcp", rpc("get_environment"))).text();
  expect(error).toContain("-32603");
  expect(error).not.toContain(privatePlan);
});

type CursorContract<A extends Brand.Brand<"EnvironmentEventCursor">> = A;
export type CheckedCursor = CursorContract<typeof PhasePage.Type.cursor>;

test("follow release decisions across CLI and MCP with fresh actions and permission checks", async () => {
  const name = "get_environment_events";
  const { operation } = approval;
  const initial = environmentSite();
  const read = Schema.decodeUnknownSync(PhasePage);
  const first = read(
    await (
      await initial.call("/p/project", command(name, { operation }))
    ).json(),
  );
  expect(first).toMatchObject({
    operation,
    mode: "snapshot",
    snapshot: environmentView,
    events: [],
  });
  expect(Schema.encodeSync(PhasePage)(first)).toEqual(first);
  const query = { operation, after: first.cursor };
  const get = async (
    site: ReturnType<typeof environmentSite>,
    args: unknown = query,
  ) => {
    const response = await site.call("/p/mcp", rpc(name, args));
    return read(bodyOf(await response.json()).result.structuredContent);
  };
  const changed = environmentSite({
    ...environmentView,
    actions: [],
    health: "unknown",
  });
  expect(await get(changed)).toMatchObject({
    mode: "resumed",
    events: [],
    snapshot: { actions: [], health: "unknown" },
  });
  const [reservation, other] = environmentView.history;
  if (!reservation || !other) throw new Error("Missing history");
  expect(Schema.is(PhasePage)({ ...first, events: [reservation] })).toBe(false);
  expect(
    Schema.is(PhasePage)({ ...first, mode: "resumed", events: [other] }),
  ).toBe(false);
  const prior = { ...other, result: "executing" as const };
  const earlier = await get(
    environmentSite({ ...environmentView, history: [prior] }),
    { operation },
  );
  const interim = await get(
    environmentSite({ ...environmentView, history: [other, prior] }),
    { operation, after: earlier.cursor },
  );
  expect(interim).toMatchObject({ mode: "resumed", events: [] });
  expect(interim.cursor).not.toBe(earlier.cursor);
  const following = environmentSite({
    ...environmentView,
    history: [reservation, other, prior],
  });
  for (const after of [earlier.cursor, interim.cursor]) {
    expect(await get(following, { operation, after })).toMatchObject({
      mode: "resumed",
      events: [reservation],
    });
  }
  const body = JSON.stringify(command(name, query));
  const alternate = await worker.fetch(
    new Request("https://another.example.com/p/project", {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
        "Cf-Access-Jwt-Assertion": owner,
        "X-Laranja-Command": "1",
      },
    }),
    initial.bindings,
  );
  expect(read(await alternate.json()).mode).toBe("snapshot");
  const approved = {
    ...reservation,
    result: "approved" as const,
    actor: other.actor,
  };
  const started = {
    ...reservation,
    result: "executing" as const,
    generation: Generation.make(approval.generation + 1),
    delegator: other.actor,
  };
  const current = {
    ...environmentView,
    phase: "executing" as const,
    generation: started.generation,
    actions: [],
    history: [started, approved, ...environmentView.history],
  };
  const next = environmentSite(current);
  const page = await get(next);
  expect(page).toMatchObject({
    mode: "resumed",
    events: [approved, started],
    snapshot: current,
  });
  expect(await get(next, { operation, after: page.cursor })).toMatchObject({
    mode: "resumed",
    events: [],
  });
  expect(
    await get(next, { ...query, operation: other.operation }),
  ).toMatchObject({ mode: "snapshot", events: [] });
  for (const history of [
    [],
    [started, approved],
    [reservation, reservation],
    [{ ...reservation, actor: other.actor }],
  ]) {
    const site = environmentSite({ ...current, history });
    expect(await get(site)).toMatchObject({ mode: "snapshot", events: [] });
  }
  expect(next.inputs).toEqual([{}, {}, {}]);
  expect(
    await (
      await next.call("/p/mcp", rpc(name, query), await sign("reader"))
    ).json(),
  ).toMatchObject({ error: { code: -32003 } });
  expect(
    await (
      await next.call("/p/mcp", rpc(name, { ...query, scope: "elsewhere" }))
    ).json(),
  ).toMatchObject({ error: { code: -32602 } });
  expect(next.inputs).toHaveLength(3);
  const binding = next.bindings.ENVIRONMENTS;
  const connected = binding.getByName;
  binding.getByName = () => ({
    async fetch() {
      return new Response(null, { status: 409 });
    },
  });
  expect((await next.call("/p/project", command(name, query))).status).toBe(
    409,
  );
  expect(
    await (await next.call("/p/mcp", rpc(name, query))).json(),
  ).toMatchObject({ error: { code: -32009 } });
  binding.getByName = connected;
  expect(await get(next)).toEqual(page);
  binding.getByName = () => ({
    async fetch() {
      return new Response(null, { status: 403 });
    },
  });
  expect(
    await (await next.call("/p/mcp", rpc(name, query))).json(),
  ).toMatchObject({ error: { code: -32003 } });
});

test("direct delivery keeps skipped tests separate from measured health across release clients", async () => {
  const view = directEnvironmentView;
  if (!view.direct) throw new Error("Missing direct delivery fixture");
  const failure = "The independent check failed. Investigate before recovery.";
  const expired = "The observation expired. Check the service independently.";
  for (const [health, label, blockers] of [
    ["healthy", "Healthy", []],
    ["unhealthy", "Unhealthy", [failure]],
    ["unknown", "Health unknown", [expired]],
    ["unknown", "Health unknown", [failure, expired]],
  ] as const) {
    const snapshot = {
      ...view,
      health,
      blockers,
      history: view.history.map((row) =>
        blockers[0] === failure && row.result === "verified"
          ? { ...row, result: "failed" as const }
          : row,
      ),
    };
    expect(snapshot.actions).toEqual([]);
    const { call, inputs } = environmentSite(snapshot);
    const page = await call("/p/environment");
    expect(page.status).toBe(200);
    const content = await page.text();
    for (const text of [
      `<b>Direct delivery · <bdi>${view.direct.serviceId}</bdi></b>`,
      "<span>Tests · Not run</span>",
      "<p>No release in progress</p>",
      `<span class="health ${health}">${label}</span>`,
      ...blockers,
      "2026-12-18T14:21:00.000Z",
      `<summary>Release evidence</summary><dl><dt>Direct delivery plan ID</dt><dd>${view.direct.planId}</dd>`,
    ])
      expect(content).toContain(text);
    expect(content).not.toContain("<form");
    expect(
      await (await call("/p/project", command("get_environment"))).json(),
    ).toEqual(snapshot);
    const get = await call("/p/mcp", rpc("get_environment"));
    expect(bodyOf(await get.json()).result.structuredContent).toEqual(snapshot);
    const operation = PhasePage.fields.operation.make("publish-welcome");
    const events = await call(
      "/p/mcp",
      rpc("get_environment_events", { operation }),
    );
    const pageData = Schema.decodeUnknownSync(PhasePage)(
      bodyOf(await events.json()).result.structuredContent,
    );
    expect(pageData.operation).toBe(operation);
    expect(pageData.mode).toBe("snapshot");
    expect(pageData.snapshot).toEqual(snapshot);
    expect(inputs).toEqual([{}, {}, {}, {}]);
  }
});

test("the release phase stays visible with and without Direct metadata", async () => {
  const active = environmentSite({
    ...directEnvironmentView,
    phase: "executing",
  });
  expect(await (await active.call("/p/environment")).text()).toContain(
    "<p>Release in progress</p>",
  );
  const idle = environmentSite({
    ...environmentView,
    phase: "idle",
    actions: [],
  });
  expect(await (await idle.call("/p/environment")).text()).toContain(
    "<b>No release in progress</b>",
  );
});
