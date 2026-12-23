import { expect, test } from "bun:test";

import { type Brand, Schema } from "effect";

import { UpdateId } from "../src/hosts/runner.ts";
import { fixture, sign, policy, owner, worker } from "./site-fixture.ts";
type Has<T extends Brand.Brand<"RunnerUpdateId">> = T;
export type Contract = Has<typeof UpdateId.Type>;
const id = "a".repeat(32);
const offer = {
  action: "stage",
  id,
  head: "b".repeat(40),
  current: "c".repeat(64),
  candidate: "d".repeat(64),
  expires: Date.now() + 600000,
};
const request = { action: "request", id };
const path = "/p/runner";
function site() {
  const s = fixture();
  s.env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    runner: "service:controller.access",
  });
  return s;
}
const host = await sign("", { common_name: "controller.access" });
test("runner activation binds the staged offer, authority and final result", async () => {
  const { call } = site();
  expect(Schema.is(UpdateId)("oops")).toBe(false);
  expect(Schema.encodeSync(UpdateId)(UpdateId.make(id))).toBe(id);
  expect((await call(path, offer)).status).toBe(403);
  expect((await call(path, offer, host)).status).toBe(200);
  expect(await (await call("/p/")).text()).toContain("Update runner");
  expect((await call(path, request, host)).status).toBe(403);
  expect((await call(path, request, await sign(""))).status).toBe(403);
  expect((await call(path, request, owner, false)).status).toBe(403);
  expect((await call(path, { ...request, id: "e".repeat(32) })).status).toBe(
    409,
  );
  const replies = await Promise.all([call(path, request), call(path, request)]);
  expect(replies.map((r) => r.status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  expect((await call(path, { action: "activated", id })).status).toBe(403);
  expect((await call(path, { action: "restored", id }, host)).status).toBe(200);
  expect(await (await call(path)).text()).toContain("restored");
  expect((await call(path, request)).status).toBe(409);
});
test("MCP and same-origin dashboard share the conditional request", async () => {
  const { env, call } = site();
  const rpc = (name: string, args: unknown) =>
    worker.fetch(
      new Request("https://example.com/p/mcp", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": owner,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method: "tools/call",
          id: 1,
          params: { name, arguments: args },
        }),
      }),
      env,
    );
  await call(path, offer, host);
  expect(await (await rpc("runner_status", {})).text()).toContain(
    offer.candidate,
  );
  const form = (origin: string) =>
    worker.fetch(
      new Request("https://example.com" + path, {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": owner,
          "content-length": "35",
          "sec-fetch-site": "same-origin",
          origin,
          "content-type": "application/x-www-form-urlencoded",
        },
        body: "id=" + id,
      }),
      env,
    );
  expect((await form("https://other.example")).status).toBe(403);
  expect(await (await rpc("request_runner_update", { id })).text()).toContain(
    "requested",
  );
  expect((await form("https://example.com")).status).toBe(409);
  const { call: second } = site();
  expect((await second(path, { ...offer, expires: 1 }, host)).status).toBe(409);
});
test("an operator can submit a same-origin form once and a disabled site exposes no update", async () => {
  const { env, call } = site();
  await call(path, offer, host);
  const r = await worker.fetch(
    new Request("https://example.com" + path, {
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": owner,
        "content-length": "35",
        "sec-fetch-site": "same-origin",
        origin: "https://example.com",
        "content-type": "application/x-www-form-urlencoded",
      },
      body: "id=" + id,
    }),
    env,
  );
  expect(r.status).toBe(303);
  expect(r.headers.get("location")).toBe("/p/");
  expect((await call(path, request)).status).toBe(409);
  expect((await fixture().call(path)).status).toBe(403);
});
test("the controller settles expiry against the latest gateway record", async () => {
  for (const requested of [false, true]) {
    const { values, call } = site();
    await call(path, offer, host);
    const expire = { action: "expire", id };
    expect((await call(path, expire, host)).status).toBe(409);
    if (requested) await call(path, request);
    const key = "runner/update-v1";
    const value = values.get(key);
    if (!value) throw new Error("Missing offer");
    values.set(key, value.replace(String(offer.expires), "1"));
    expect(await (await call(path, expire, host)).text()).toContain(
      requested ? "failed" : "expired",
    );
    expect((await call(path, request)).status).toBe(409);
  }
});
