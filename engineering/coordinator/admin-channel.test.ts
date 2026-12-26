import { expect, test } from "bun:test";

import { Effect } from "effect";

import { initialState } from "../../src/release/index.ts";
import admin from "./admin-channel.ts";

const origin = "https://site.example.org";
const path = "/p/coordinator-admin";
const scope = "example/site/production";
const assertion = "Cf-Access-Jwt-Assertion";
const orderHeader = "X-Laranja-Order";
const token = "header.payload.signature";
const digest = "a1".repeat(32);
const receipt = { epoch: 12, writer: "coordinator", pointer: initialState };

const request = (
  headers: Record<string, string> = {},
  init: RequestInit = {},
  url = origin + path,
) =>
  new Request(url, {
    method: "POST",
    ...init,
    headers: {
      [assertion]: token,
      [orderHeader]: digest,
      "X-Laranja-Epoch": "99",
      Cookie: "CF_Authorization=irrelevant",
      Authorization: "irrelevant",
      ...headers,
    },
  });
const without = (name: string) => {
  const input = request();
  input.headers.delete(name);
  return input;
};

const run = (...args: Parameters<typeof admin.fetch>) =>
  Effect.promise(() => admin.fetch(...args));
function fixture(reply: () => Promise<Response>) {
  const calls: { name: string; input: Request }[] = [];
  const env = {
    SITE_ORIGIN: origin,
    ENVIRONMENT_SCOPE: scope,
    ORDER_DIGEST: digest,
    ENVIRONMENTS: {
      getByName: (name: string) => ({
        fetch(input: Request) {
          calls.push({ name, input });
          return reply();
        },
      }),
    },
  };
  return { calls, env };
}
const expectEmpty = Effect.fn("test.expectEmpty")(function* (
  response: Response,
  status: number,
) {
  expect(response.status).toBe(status);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(yield* Effect.promise(() => response.text())).toBe("");
});

test("forwards only the assertion and order to the fixed handover and returns its receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(
          Response.json(receipt, { headers: { "X-Private": "private" } }),
        ),
      );
      const response = yield* run(request(), env);
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.has("X-Private")).toBe(false);
      expect(
        yield* Effect.promise((): Promise<unknown> => response.json()),
      ).toEqual(receipt);
      expect(calls).toHaveLength(1);
      const call = calls.at(0);
      expect(call?.name).toBe(scope);
      expect(call?.input.url).toBe("https://coordinator.invalid/_handover");
      expect(call?.input.method).toBe("POST");
      expect(call?.input.redirect).toBe("manual");
      expect(call?.input.body).toBeNull();
      expect(call && Object.fromEntries(call.input.headers)).toEqual({
        [assertion.toLowerCase()]: token,
        [orderHeader.toLowerCase()]: digest,
      });
    }),
  ));

test("accepts every known writer and an explicitly empty body", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const writer of ["pilot", "paused", "coordinator"]) {
        const { calls, env } = fixture(() =>
          Promise.resolve(Response.json({ ...receipt, writer })),
        );
        const input = request({ "Content-Length": "0" }, { body: "" });
        const response = yield* run(input, env);
        expect(response.status).toBe(200);
        expect(
          yield* Effect.promise((): Promise<unknown> => response.json()),
        ).toEqual({ ...receipt, writer });
        expect(calls).toHaveLength(1);
        expect(calls.at(0)?.input.body).toBeNull();
      }
    }),
  ));

test("rejects other routes, browsers, bodies, assertions and orders before dispatch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json(receipt)),
      );
      for (const { input, status } of [
        { input: request({}, {}, origin + "/_handover"), status: 404 },
        { input: request({}, {}, origin + path + "/"), status: 404 },
        { input: request({}, {}, origin + path + "?epoch=1"), status: 404 },
        {
          input: request({}, {}, "https://other.example.org" + path),
          status: 404,
        },
        { input: request({}, { method: "GET" }), status: 405 },
        { input: request({}, { method: "PUT" }), status: 405 },
        { input: request({ Origin: origin }), status: 403 },
        { input: request({ Origin: "null" }), status: 403 },
        { input: request({ "Sec-Fetch-Site": "none" }), status: 403 },
        { input: request({ "Sec-Fetch-Mode": "navigate" }), status: 403 },
        { input: without(assertion), status: 403 },
        { input: request({ [assertion]: "" }), status: 403 },
        { input: request({ [assertion]: "unsigned" }), status: 403 },
        { input: request({ [assertion]: `${token}, ${token}` }), status: 403 },
        { input: without(orderHeader), status: 403 },
        { input: request({ [orderHeader]: "b".repeat(64) }), status: 403 },
        { input: request({ [orderHeader]: digest.slice(1) }), status: 403 },
        {
          input: request({ [orderHeader]: digest.toUpperCase() }),
          status: 403,
        },
        {
          input: request({ [orderHeader]: `${digest}, ${digest}` }),
          status: 403,
        },
        { input: request({}, { body: "{}" }), status: 400 },
      ]) {
        yield* expectEmpty(yield* run(input, env), status);
      }
      expect(calls).toHaveLength(0);
    }),
  ));

test("rejects invalid configuration before dispatch even when the caller agrees with it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json(receipt)),
      );
      for (const bad of [
        { SITE_ORIGIN: "http://site.example.org" },
        { ENVIRONMENT_SCOPE: "example/site/preview" },
      ]) {
        yield* expectEmpty(yield* run(request(), { ...env, ...bad }), 500);
      }
      for (const order of ["", digest.slice(1), digest.toUpperCase()]) {
        const input = request({ [orderHeader]: order });
        yield* expectEmpty(
          yield* run(input, { ...env, ORDER_DIGEST: order }),
          500,
        );
      }
      expect(calls).toHaveLength(0);
    }),
  ));

test("treats a late coordinator denial as unknown and discloses nothing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(new Response("private", { status: 403 })),
      );
      yield* expectEmpty(yield* run(request(), env), 503);
      expect(calls).toHaveLength(1);
    }),
  ));

test("reports every unexpected result as an unknown outcome without retrying", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const result of [
        () => Promise.resolve(new Response("private", { status: 409 })),
        () => Promise.resolve(new Response("private", { status: 500 })),
        () => Promise.resolve(new Response("private", { status: 503 })),
        () => Promise.resolve(new Response(null, { status: 204 })),
        () => Promise.resolve(Response.json(receipt, { status: 201 })),
        () => Promise.resolve(Response.redirect(origin)),
        () => Promise.resolve(new Response("private")),
        () => Promise.resolve(Response.json({})),
        () => Promise.resolve(Response.json({ ...receipt, extra: true })),
        () =>
          Promise.resolve(
            Response.json({
              ...receipt,
              pointer: { ...initialState, extra: true },
            }),
          ),
        () => Promise.resolve(Response.json({ ...receipt, pointer: null })),
        () => Promise.resolve(Response.json({ ...receipt, writer: "other" })),
        () => Promise.resolve(Response.json({ ...receipt, epoch: 0 })),
        () => Promise.resolve(Response.json({ ...receipt, epoch: -1 })),
        () => Promise.resolve(Response.json({ ...receipt, epoch: 1.5 })),
        () => Promise.resolve(Response.json({ ...receipt, epoch: 2 ** 53 })),
        () => Promise.resolve(Response.json({ ...receipt, epoch: "12" })),
        () => Promise.reject(new Error("offline")),
      ]) {
        const { calls, env } = fixture(result);
        yield* expectEmpty(yield* run(request(), env), 503);
        expect(calls).toHaveLength(1);
      }
    }),
  ));

test(
  "reports a stalled coordinator as an unknown outcome without retrying",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { calls, env } = fixture(
          () => Promise.withResolvers<Response>().promise,
        );
        yield* expectEmpty(yield* run(request(), env), 503);
        expect(calls).toHaveLength(1);
      }),
    ),
  10_000,
);
