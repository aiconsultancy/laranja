import { expect, test } from "bun:test";

import {
  gatewayVersionBinding,
  gatewayVersionHeader,
} from "../src/hosts/gateway-version.ts";
import { gateway, type Store } from "../src/hosts/gateway.ts";
import { authorize, owner, policy, sign } from "./site-fixture.ts";

const version = "1b2c3d4e-5f60-4a71-8b82-9c0d1e2f3a4b";
const metadata = { id: version, tag: "private-tag", timestamp: "private-time" };

function setup(versionMetadata: unknown, accessPolicy: typeof policy = policy) {
  let storeCalls = 0;
  const unexpectedStoreCall = () => {
    storeCalls++;
    throw new Error("Gateway version route must not touch the store");
  };
  const STORE: Store = {
    get: unexpectedStoreCall,
    head: unexpectedStoreCall,
    put: unexpectedStoreCall,
  };
  const worker = gateway(authorize);
  return async (token = owner, method = "GET", path = "/p/gateway-version") => {
    const response = await worker.fetch(
      new Request(`https://example.com${path}`, {
        method,
        headers: token ? { "Cf-Access-Jwt-Assertion": token } : {},
      }),
      {
        STORE,
        ACCESS_POLICY: JSON.stringify(accessPolicy),
        ...(versionMetadata === undefined
          ? {}
          : { [gatewayVersionBinding]: versionMetadata }),
      },
    );
    expect(storeCalls).toBe(0);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return response;
  };
}

test("gateway version returns only the serving version for callers with both permissions", async () => {
  const request = setup(metadata);
  for (const token of [owner, await sign(""), await sign("prod")]) {
    const response = await request(token);
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({ version });
  }
});

test("gateway version requires Access authentication, preview read and production status", async () => {
  const request = setup(metadata);
  for (const token of ["", await sign("reader"), await sign("outsider")]) {
    const response = await request(token);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
  }
  const productionOnly = setup(metadata, {
    ...policy,
    members: policy.members.filter(
      ({ principal, team }) => principal !== "user:prod" || team !== "review",
    ),
  });
  const denied = await productionOnly(await sign("prod"));
  expect(denied.status).toBe(403);
  expect(await denied.text()).toBe("");
});

test("gateway version is read-only and fails closed without valid runtime metadata", async () => {
  const rejected = await setup(metadata)(owner, "POST");
  expect(rejected.status).toBe(405);
  expect(rejected.headers.get("Allow")).toBe("GET");
  expect(await rejected.text()).toBe("");
  for (const missingOrInvalid of [
    undefined,
    null,
    "invalid",
    { id: 1 },
    { id: "invalid" },
    { tag: version },
  ]) {
    const response = await setup(missingOrInvalid)();
    expect(response.status).toBe(503);
    expect(await response.text()).toBe("");
  }
});

test("identity binds the authenticated response to the same runtime version", async () => {
  const request = setup(metadata);
  const identity = await request(owner, "GET", "/p/identity");
  expect(identity.status).toBe(200);
  expect(identity.headers.get(gatewayVersionHeader)).toBe(version);
  expect(await identity.json()).toEqual({
    principal: "user:owner",
    read: true,
    publish: true,
  });

  const noGrant = await request(await sign("outsider"), "GET", "/p/identity");
  expect(noGrant.status).toBe(200);
  expect(noGrant.headers.get(gatewayVersionHeader)).toBe(version);
  expect(await noGrant.json()).toEqual({
    principal: "user:outsider",
    read: false,
    publish: false,
  });

  const anonymous = await request("", "GET", "/p/identity");
  expect(anonymous.status).toBe(403);
  expect(anonymous.headers.get(gatewayVersionHeader)).toBeNull();
});

test("identity remains usable without valid runtime metadata", async () => {
  for (const binding of [undefined, { id: "malformed" }]) {
    const response = await setup(binding)(owner, "GET", "/p/identity");
    expect(response.status).toBe(200);
    expect(response.headers.get(gatewayVersionHeader)).toBeNull();
    expect(await response.json()).toEqual({
      principal: "user:owner",
      read: true,
      publish: true,
    });
  }
});
