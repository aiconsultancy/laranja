import { expect, test } from "bun:test";

import { Schema } from "effect";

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
const browser = (fields: Record<string, string>, token = owner) => {
  const body = new URLSearchParams(fields).toString();
  return new Request("https://example.com/p/settings", {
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

test("MCP advertises only the caller's project operations and rejects unexpected inputs", async () => {
  const { call } = site();
  const list = async (token: string) => {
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
  };
  const admin = await list(owner);
  expect(admin).toContain("apply_project_config");
  expect(admin).toContain("get_observation");
  expect(admin).not.toContain("report_observation");
  const reader = await list(await sign("reader"));
  expect(reader).toContain("get_project_config");
  expect(reader).toContain("watch_change_events");
  expect(reader).not.toContain("apply_project_config");
  expect(reader).not.toContain("get_observation");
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
  for (const key of values.keys())
    if (key.startsWith("preview-config/")) values.set(key, "damaged");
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
