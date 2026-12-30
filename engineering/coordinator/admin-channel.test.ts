import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { initialState } from "../../src/release/index.ts";
import admin from "./admin-channel.ts";
import approval from "./approval-channel.ts";
import inspectImport from "./import-status-channel.ts";
import receiptReader from "./receipt-channel.ts";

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

// Retain the pre-v2 response decoder to exercise a relay-only rollback.
const legacyReply = Schema.decodeEffect(
  Schema.fromJsonString(Schema.Struct({ staged: Schema.Boolean })),
  { onExcessProperty: "error" },
);
const statusUrl = origin + "/p/coordinator-import-status";
const readStatus = (...args: Parameters<typeof inspectImport.fetch>) =>
  Effect.promise(() => inspectImport.fetch(...args));

test("an isolated Import inspection can report presence or absence but cannot dispatch a handover", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const staged of [false, true]) {
        const answer = {
          version: 2,
          order: digest,
          orderType: "signed",
          staged,
        };
        expect(
          yield* Effect.flip(
            legacyReply(
              yield* Effect.promise(() => Response.json(answer).text()),
            ),
          ),
        ).toBeDefined();
        const { calls, env } = fixture(() =>
          Promise.resolve(Response.json(answer)),
        );
        const input = request({}, {}, statusUrl);
        yield* expectEmpty(yield* run(input, env), 404);
        yield* expectEmpty(yield* readStatus(request(), env), 404);
        expect(calls).toHaveLength(0);
        const response = yield* readStatus(input, env);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(
          yield* Effect.promise((): Promise<unknown> => response.json()),
        ).toEqual(answer);
        expect(calls).toHaveLength(1);
        const call = calls.at(0);
        expect(call?.name).toBe(scope);
        expect(call?.input.url).toBe(
          "https://coordinator.invalid/_import-status",
        );
        expect(call?.input.method).toBe("POST");
        expect(call?.input.redirect).toBe("manual");
        expect(call?.input.body).toBeNull();
        expect(call && Object.fromEntries(call.input.headers)).toEqual({
          [assertion.toLowerCase()]: token,
          [orderHeader.toLowerCase()]: digest,
        });
      }
    }),
  ));

test("Import inspection refuses unauthorised input and keeps uncertain results distinct from absence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json({ staged: false })),
      );
      for (const [input, status] of [
        [request({}, {}, statusUrl + "?execute=true"), 404],
        [request({}, { method: "GET" }, statusUrl), 405],
        [request({ Origin: origin }, {}, statusUrl), 403],
        [request({ "Sec-Fetch-Site": "none" }, {}, statusUrl), 403],
        [request({ [assertion]: "" }, {}, statusUrl), 403],
        [request({ [orderHeader]: "b".repeat(64) }, {}, statusUrl), 403],
        [request({}, { body: "Import" }, statusUrl), 400],
      ] as const) {
        yield* expectEmpty(yield* readStatus(input, env), status);
      }
      expect(calls).toHaveLength(0);
      for (const reply of [
        Response.json(receipt),
        Response.json({ staged: true }),
        Response.json({ staged: false }),
        Response.json({
          version: 1,
          order: digest,
          orderType: "signed",
          staged: true,
        }),
        Response.json({
          version: 2,
          order: "b".repeat(64),
          orderType: "signed",
          staged: true,
        }),
        Response.json(
          { version: 2, order: digest, orderType: "signed", staged: true },
          { status: 409 },
        ),
        Response.json({ staged: "false" }),
        Response.json({ staged: false, pointer: initialState }),
        Response.json({ staged: false }, { status: 409 }),
        new Response(null, { status: 404 }),
        new Response(""),
      ]) {
        const probe = fixture(() => Promise.resolve(reply));
        yield* expectEmpty(
          yield* readStatus(request({}, {}, statusUrl), probe.env),
          503,
        );
        expect(probe.calls).toHaveLength(1);
      }
    }),
  ));

const approvalUrl = origin + "/p/coordinator-approval";
const approve = (...args: Parameters<typeof approval.fetch>) =>
  Effect.promise(() => approval.fetch(...args));
const approved = {
  order: digest,
  step: "Pause",
  approver: "user:approver",
  expires: 1_800_000_000_000,
};

test("an isolated approval relays only the caller's decision and cannot dispatch or inspect a handover", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const step of ["Import", "Pause", "Activate", "Restore"]) {
        const { calls, env } = fixture(() =>
          Promise.resolve(
            Response.json(
              { ...approved, step },
              { headers: { "X-Private": "private" } },
            ),
          ),
        );
        const input = request({}, {}, approvalUrl);
        yield* expectEmpty(yield* run(input, env), 404);
        yield* expectEmpty(yield* readStatus(input, env), 404);
        yield* expectEmpty(yield* approve(request(), env), 404);
        yield* expectEmpty(
          yield* approve(request({}, {}, statusUrl), env),
          404,
        );
        expect(calls).toHaveLength(0);
        const response = yield* approve(input, env);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.has("X-Private")).toBe(false);
        expect(
          yield* Effect.promise((): Promise<unknown> => response.json()),
        ).toEqual({ ...approved, step });
        expect(calls).toHaveLength(1);
        const call = calls.at(0);
        expect(call?.name).toBe(scope);
        expect(call?.input.url).toBe(
          "https://coordinator.invalid/_handover-approval",
        );
        expect(call?.input.method).toBe("POST");
        expect(call?.input.redirect).toBe("manual");
        expect(call?.input.body).toBeNull();
        expect(call && Object.fromEntries(call.input.headers)).toEqual({
          [assertion.toLowerCase()]: token,
          [orderHeader.toLowerCase()]: digest,
        });
      }
    }),
  ));

test("an approval relay refuses unauthorised input and reports anything but an exact receipt as unknown", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json(approved)),
      );
      for (const [input, status] of [
        [request({}, {}, approvalUrl + "?approver=user:other"), 404],
        [request({}, { method: "GET" }, approvalUrl), 405],
        [request({ Origin: origin }, {}, approvalUrl), 403],
        [request({ "Sec-Fetch-Site": "none" }, {}, approvalUrl), 403],
        [request({ [assertion]: "" }, {}, approvalUrl), 403],
        [request({ [orderHeader]: "b".repeat(64) }, {}, approvalUrl), 403],
        [request({}, { body: "Approve" }, approvalUrl), 400],
      ] as const) {
        yield* expectEmpty(yield* approve(input, env), status);
      }
      expect(calls).toHaveLength(0);
      const { approver: _, ...anonymous } = approved;
      for (const reply of [
        Response.json(receipt),
        Response.json({ staged: true }),
        Response.json(anonymous),
        Response.json({ ...approved, step: "Deliver" }),
        Response.json({ ...approved, order: "a1" }),
        Response.json({ ...approved, approver: "approver" }),
        Response.json({ ...approved, expires: 0 }),
        Response.json({ ...approved, extra: true }),
        Response.json(approved, { status: 201 }),
        new Response("private", { status: 403 }),
        new Response("private", { status: 409 }),
        new Response(""),
      ]) {
        const probe = fixture(() => Promise.resolve(reply));
        yield* expectEmpty(
          yield* approve(request({}, {}, approvalUrl), probe.env),
          503,
        );
        expect(probe.calls).toHaveLength(1);
      }
    }),
  ));

const receiptUrl = origin + "/p/coordinator-receipt";
const inspect = (...args: Parameters<typeof receiptReader.fetch>) =>
  Effect.promise(() => receiptReader.fetch(...args));

test("the receipt channel pins the operator request and retains conflict warnings without claiming success", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const instruction = { _tag: "Restore", scope, epoch: 2 };
      const fence = {
        scope,
        epoch: 3,
        phase: "restored",
        pointer: initialState,
      };
      const saved = {
        order: digest,
        approvedAt: 37,
        receipt: { instruction, fence },
      };
      const stamp = digest + ":37";
      const confirmed = { ...saved, reopening: { _tag: "Confirmed", stamp } };
      const conflict = { ...saved, reopeningEvidence: "unverified" };
      const transition = (_tag: string, epoch: number, phase: string) => ({
        ...saved,
        receipt: {
          instruction: { _tag, epoch, scope },
          fence: { ...fence, epoch: epoch + 1, phase },
        },
      });
      const pause = transition("Pause", 1, "paused");
      const activate = transition("Activate", 2, "active");
      for (const [status, answer] of [
        [200, confirmed],
        [200, pause],
        [200, activate],
        [409, { ...pause, reopeningEvidence: "unverified" }],
        [409, { ...activate, importExecution: "unverified" }],
        [
          200,
          {
            ...transition("Restore", 3, "restored"),
            reopening: confirmed.reopening,
          },
        ],
        [
          200,
          {
            ...saved,
            reopening: { _tag: "Unconfirmed", fence: "prior", stamps: [stamp] },
          },
        ],
        [200, { ...saved, reopening: { _tag: "NoRecord" } }],
        [409, conflict],
        [409, { ...confirmed, importExecution: "unverified" }],
        [409, { ...conflict, importExecution: "unverified" }],
      ] as const) {
        const { env, calls } = fixture(() =>
          Promise.resolve(
            Response.json(answer, {
              status,
              headers: { "X-Private": "secret" },
            }),
          ),
        );
        const response = yield* inspect(request({}, {}, receiptUrl), env);
        expect(response.status).toBe(status);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
        expect(response.headers.has("X-Private")).toBe(false);
        expect(yield* Effect.promise<unknown>(() => response.json())).toEqual(
          answer,
        );
        expect(calls).toHaveLength(1);
        const call = calls.at(0);
        expect(call?.name).toBe(scope);
        expect(call?.input.url).toBe(
          "https://coordinator.invalid/_handover-receipt",
        );
        expect(call?.input.method).toBe("POST");
        expect(call?.input.redirect).toBe("manual");
        expect(call?.input.body).toBeNull();
        expect(call && Object.fromEntries(call.input.headers)).toEqual({
          [assertion.toLowerCase()]: token,
          [orderHeader.toLowerCase()]: digest,
        });
      }
      const streamed = fixture(() => Promise.resolve(Response.json(confirmed)));
      const empty = request({}, { body: "" }, receiptUrl);
      empty.headers.delete("Content-Length");
      expect(empty.body).not.toBeNull();
      expect((yield* inspect(empty, streamed.env)).status).toBe(200);
      expect(streamed.calls).toHaveLength(1);
      const plain = fixture(() =>
        Promise.resolve(new Response(null, { status: 409 })),
      );
      yield* expectEmpty(
        yield* inspect(request({}, {}, receiptUrl), plain.env),
        503,
      );
      const blocked = fixture(() => Promise.resolve(Response.json(confirmed)));
      for (const [input, status] of [
        [request(), 404],
        [request({}, {}, statusUrl), 404],
        [request({}, {}, approvalUrl), 404],
        [request({}, {}, receiptUrl + "?execute=true"), 404],
        [request({}, { method: "GET" }, receiptUrl), 405],
        [request({ Origin: origin }, {}, receiptUrl), 403],
        [request({ "Sec-Fetch-Site": "none" }, {}, receiptUrl), 403],
        [request({ [assertion]: "" }, {}, receiptUrl), 403],
        [request({ [orderHeader]: "b".repeat(64) }, {}, receiptUrl), 403],
        [request({}, { body: "Restore" }, receiptUrl), 400],
        [
          request({ "Content-Length": "0" }, { body: "unexpected" }, statusUrl),
          404,
        ],
        [request({ "Content-Length": "2" }, {}, receiptUrl), 400],
        [
          request({ "Content-Length": "0" }, { body: "Restore" }, receiptUrl),
          400,
        ],
      ] as const)
        yield* expectEmpty(yield* inspect(input, blocked.env), status);
      expect(blocked.calls).toHaveLength(0);
      for (const [status, answer] of [
        [409, confirmed],
        [200, transition("Pause", 2, "paused")],
        [200, conflict],
        [200, saved],
        [200, { ...confirmed, importExecution: "unverified" }],
        [409, { ...confirmed, reopeningEvidence: "unverified" }],
        [403, confirmed],
        [200, { ...confirmed, order: "b".repeat(64) }],
        [200, { ...confirmed, operator: "user:private" }],
        [
          200,
          {
            ...confirmed,
            receipt: {
              instruction: { ...instruction, scope: "other/site/production" },
              fence,
            },
          },
        ],
        [
          200,
          {
            ...confirmed,
            receipt: { instruction, fence: { ...fence, epoch: 4 } },
          },
        ],
        [
          200,
          {
            ...confirmed,
            receipt: { instruction, fence: { ...fence, phase: "active" } },
          },
        ],
        [
          200,
          {
            ...confirmed,
            receipt: {
              instruction,
              fence: { ...fence, scope: "other/site/production" },
            },
          },
        ],
        [
          200,
          {
            ...confirmed,
            reopening: {
              _tag: "Unconfirmed",
              fence: "prior",
              stamps: [stamp, stamp],
            },
          },
        ],
        [
          200,
          { ...confirmed, reopening: { _tag: "Confirmed", stamp: "invalid" } },
        ],
        [409, null],
      ] as const) {
        const { env, calls } = fixture(() =>
          Promise.resolve(Response.json(answer, { status })),
        );
        yield* expectEmpty(
          yield* inspect(request({}, {}, receiptUrl), env),
          503,
        );
        expect(calls).toHaveLength(1);
      }
    }),
  ));
