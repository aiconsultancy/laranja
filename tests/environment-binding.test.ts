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

test("production files and an absent stylesheet identify their exact serving snapshot, previews never do", async () => {
  const { env: site, verified } = fixture();
  const first = await verified("welcome", 0, "body {}");
  const second = await verified("intro", 0);
  let generation = 11;
  const bindings = {
    ...env(),
    STORE: site.STORE,
    ENVIRONMENTS: {
      getByName: () => ({
        fetch(request: Request) {
          expect(new URL(request.url).pathname).toBe("/_serving");
          const current =
            generation < 13 ? first.artifactDigest : second.artifactDigest;
          return Promise.resolve(
            Response.json({
              generation: generation++,
              current,
              previous: null,
            }),
          );
        },
      }),
    },
  };
  const get = (path: string) =>
    worker.fetch(
      new Request("https://example.com" + path, {
        headers: { "Cf-Access-Jwt-Assertion": owner },
      }),
      bindings,
    );
  for (const [path, status, expected] of [
    ["/", 200, "11"],
    ["/styles.css", 200, "12"],
    ["/styles.css", 404, "13"],
    ["/p/" + first.key + "/", 200, null],
    ["/p/" + first.key + "/styles.css", 200, null],
    ["/p/" + second.key + "/styles.css", 404, null],
  ] as const) {
    const res = await get(path);
    expect(res.status).toBe(status);
    expect(res.headers.get("X-Laranja-Generation")).toBe(expected);
  }
  expect(generation).toBe(14);
});

test("the exported gateway returns 503 when the coordinator resets after headers", async () => {
  const request = new Request("https://example.com/");
  const result = await worker.fetch(request, {
    ...env(),
    ENVIRONMENTS: {
      getByName: () => ({
        async fetch() {
          let first = true;
          return new Response(
            new ReadableStream<Uint8Array>({
              pull(controller) {
                if (!first) return controller.error(new Error("private-token"));
                controller.enqueue(new TextEncoder().encode("{"));
                first = false;
              },
            }),
          );
        },
      }),
    },
  });
  expect(result.status).toBe(503);
  expect(await result.text()).not.toContain("private-token");
});

test("the gateway preserves a split UTF-8 character in a coordinator blocker", async () => {
  const request = new Request("https://example.com/p/environment", {
    headers: { "Cf-Access-Jwt-Assertion": owner },
  });
  const blocker = "revisão";
  const bytes = new TextEncoder().encode(
    JSON.stringify({ ...environmentView, blockers: [blocker] }),
  );
  const split = bytes.indexOf(0xc3) + 1;
  expect(split).toBeGreaterThan(0);
  const response = await worker.fetch(request, {
    ...env(),
    ENVIRONMENTS: {
      getByName: () => ({
        async fetch() {
          return new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(bytes.subarray(0, split));
                controller.enqueue(bytes.subarray(split));
                controller.close();
              },
            }),
          );
        },
      }),
    },
  });
  expect(response.status).toBe(200);
  expect(await response.text()).toContain(blocker);
});
