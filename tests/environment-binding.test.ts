import { expect, test } from "bun:test";

import { environmentView } from "./environment-client-fixture.ts";
import { fixture, owner, policy, worker } from "./site-fixture.ts";

const env = () => ({
  ...fixture().env,
  ACCESS_POLICY: JSON.stringify({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "welcome" },
  }),
  ENVIRONMENT_SCOPE: environmentView.scope,
});

test("a missing environment binding cannot silently enable pilot writes or serve a stale release", async () => {
  const bindings = env();
  const submit = new Request("https://example.com/_release", {
    method: "POST",
    body: JSON.stringify({ action: "rollback", generation: 0 }),
    headers: {
      "X-Laranja-Command": "1",
      "Cf-Access-Jwt-Assertion": owner,
      "content-length": "36",
    },
  });
  expect((await worker.fetch(submit, bindings)).status).toBe(503);
  expect(
    (await worker.fetch(new Request("https://example.com/"), bindings)).status,
  ).toBe(503);
});

test("the gateway binds the operator to its own origin, scope and trusted writer epoch", async () => {
  const bindings = env();
  const origin = "https://example.test";
  const check = {
    kind: "gateway",
    approval: "a".repeat(64),
    origin,
    scope: environmentView.scope,
  };
  const different = {
    origin: "https://another.test",
    scope: "studio/other/production",
  };
  const calls: string[] = [];
  let reply = check;
  const configured = {
    ...bindings,
    ACCESS_POLICY: JSON.stringify({
      ...policy,
      runner: "service:runner.access",
      changeScope: { organizationId: "studio", projectId: "welcome" },
    }),
    ENVIRONMENT_EPOCH: "3",
    ENVIRONMENTS: {
      getByName: (scope: string) => ({
        async fetch(request: Request) {
          calls.push(scope);
          expect(request.headers.get("X-Laranja-Epoch")).toBe("3");
          expect(request.headers.get("Cf-Access-Jwt-Assertion")).toBe(owner);
          expect(request.headers.has("Cookie")).toBe(false);
          expect(await request.json()).toEqual(check);
          return Response.json(reply);
        },
      }),
    },
  };
  const submit = (input: unknown) => {
    const body = JSON.stringify(input);
    return worker.fetch(
      new Request(origin + "/p/platform", {
        method: "POST",
        body,
        headers: {
          "X-Laranja-Command": "1",
          "X-Laranja-Epoch": "99",
          "Cf-Access-Jwt-Assertion": owner,
          Cookie: "theme=dark",
          "Content-Type": "application/json",
          "Content-Length": String(body.length),
        },
      }),
      configured,
    );
  };
  expect((await submit({ ...check, origin: different.origin })).status).toBe(
    409,
  );
  expect((await submit({ ...check, scope: different.scope })).status).toBe(409);
  expect(calls).toHaveLength(0);
  expect((await submit(check)).status).toBe(200);
  reply = { ...check, origin: different.origin };
  expect((await submit(check)).status).toBe(409);
  expect(calls).toEqual([check.scope, check.scope]);
});
