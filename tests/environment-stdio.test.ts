import { expect, test } from "bun:test";
import { join } from "node:path";

import { Clock, Effect, Fiber, Latch, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  EnvironmentView,
  HeldGateway,
} from "../src/hosts/environment-contract.ts";
import {
  phasePage,
  PhaseQuery,
  PhasePage,
} from "../src/hosts/environment-events.ts";
import {
  operations,
  environmentTool,
} from "../src/hosts/project-operations.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import {
  directEnvironmentView,
  platformEnvironmentView,
  platformRelease,
} from "./environment-client-fixture.ts";
import {
  jsonrpc,
  initialize,
  ready,
  start,
  list,
  get,
  operation,
  events,
  encode,
  bytes,
  decode,
  readerIdentity,
  client,
  gatewayView as view,
} from "./environment-stdio-client.ts";
import { heldGateway } from "./held-gateway-fixture.ts";

const deniedReads = [get.id, events.id].map((id) => ({
  jsonrpc,
  id,
  error: { code: -32003, message: "Access denied" },
}));
const fields = Schema.decodeUnknownSync(
  Schema.Struct({
    id: Schema.Union([Schema.String, Schema.Int]),
    result: Schema.Struct({
      content: Schema.Tuple([
        Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      ]),
      structuredContent: Schema.Unknown,
    }),
  }),
);

const command = [
  process.execPath,
  "--no-env-file",
  join(import.meta.dir, "environment-stdio-fixture.ts"),
];
function run(input: Uint8Array, mode = "normal", status = 0) {
  const child = Bun.spawnSync([...command, mode], {
    env: {},
    stdin: input,
    stdout: "pipe",
    stderr: "pipe",
    timeout: 5000,
  });
  expect(child.exitCode).toBe(status);
  expect(child.stderr.toString()).toBe("");
  const raw = child.stdout.toString();
  expect(raw).not.toMatch(
    /Cf-Access|private-token|\/private\/path|eyJ[a-zA-Z0-9_-]+\.|environment-stdio-fixture/,
  );
  if (!raw) return [];
  expect(raw.endsWith("\n")).toBe(true);
  return raw
    .slice(0, -1)
    .split("\n")
    .map((line) => decode(line));
}
function data(value: unknown) {
  const { result } = fields(value);
  expect(decode(result.content[0].text)).toEqual(result.structuredContent);
  return result.structuredContent;
}

test("a real stdio client lists just two tools, reads Direct delivery and resumes the shared event cursor", () => {
  const results = run(bytes(...start, list, get, events));
  expect(results).toHaveLength(4);
  expect(results[0]).toEqual({
    jsonrpc,
    id: 1,
    result: {
      protocolVersion: "2025-11-25",
      capabilities: { tools: {} },
      serverInfo: { name: "laranja", version: "0.1.0" },
    },
  });
  const tools = operations
    .filter((op) =>
      ["get_environment", "get_environment_events"].includes(op.name),
    )
    .map((op) => op.tool);
  expect(results[1]).toEqual({ jsonrpc, id: 2, result: { tools } });
  expect(data(results[2])).toEqual(directEnvironmentView);
  const page = Schema.decodeUnknownSync(PhasePage)(data(results[3]));
  expect(page).toMatchObject({
    operation,
    mode: "snapshot",
    snapshot: directEnvironmentView,
    events: [],
  });
  const resume = {
    ...events,
    params: { ...events.params, arguments: { operation, after: page.cursor } },
  };
  const again = run(bytes(...start, resume));
  expect(data(again[1])).toEqual({ ...page, mode: "resumed" });
  const peer = run(bytes(...start, resume), "peer");
  const fresh = Schema.decodeUnknownSync(PhasePage)(data(peer[1]));
  expect(fresh.mode).toBe("snapshot");
  expect(fresh.cursor).not.toBe(page.cursor);
});

test.each([
  "reader",
  "expire",
  "rollback",
  "reverse",
  "expire-under-backpressure",
  "suspend",
  "suspend-in-grant",
  "revoke",
  "revoke-at-delivery",
  "refused",
])(
  "the signed gateway reader cannot deliver unavailable state (%s)",
  (mode) => {
    const result = run(bytes(...start, list, get, events), mode);
    if (mode === "reader")
      expect(result[1]).toEqual({ jsonrpc, id: 2, result: { tools: [] } });
    expect(result.slice(2)).toEqual(deniedReads);
  },
);

test("phase order, duplicate IDs, actor overrides, malformed arguments and write calls are refused", () => {
  const result = run(
    bytes(
      { ...get, id: 0 },
      {
        ...initialize,
        id: 8,
        params: { ...initialize.params, protocolVersion: "older" },
      },
      initialize,
      { ...list, id: 9 },
      ready,
      initialize,
      {
        ...get,
        id: 4,
        params: { name: "act_environment", arguments: { action: "Approve" } },
      },
      {
        ...get,
        id: 5,
        params: { ...get.params, arguments: { actor: "private-token" } },
      },
      {
        ...events,
        id: 6,
        params: {
          ...events.params,
          arguments: { operation, after: "/private/path" },
        },
      },
      { ...get, id: 7, params: { name: "import_preview" } },
      { ...get, id: 10, method: "unknown" },
      { jsonrpc, id: 11, method: "ping" },
    ),
  );
  expect(result).toHaveLength(11);
  for (const [index, code] of [
    [0, -32600],
    [1, -32602],
    [3, -32600],
    [4, -32600],
    [5, -32602],
    [6, -32602],
    [7, -32602],
    [8, -32602],
    [9, -32601],
  ] as const)
    expect(result[index]).toMatchObject({ error: { code } });
  expect(result[10]).toEqual({ jsonrpc, id: 11, result: {} });
});

test("invalid UTF-8, duplicate names, batches and unfinished or oversized frames never reach a tool", () => {
  const bad = Buffer.concat([
    bytes(...start),
    Buffer.from([0xff, 10]),
    Buffer.from(
      '{"jsonrpc":"2.0","id":9,"method":"tools/call","params":{"name":"act_environment","name":"get_environment"}}\n',
    ),
    bytes([get], { ...get, id: "/private/path" }, get),
  ]);
  const result = run(bad);
  expect(result).toHaveLength(6);
  expect(result.slice(1, 5)).toEqual(
    [-32700, -32700, -32600, -32600].map((code) => ({
      jsonrpc,
      id: null,
      error: {
        code,
        message: code === -32700 ? "Parse error" : "Invalid request",
      },
    })),
  );
  expect(data(result[5])).toEqual(directEnvironmentView);
  for (const suffix of [Buffer.from(encode(get)), Buffer.alloc(16385, 32)])
    expect(
      run(Buffer.concat([bytes(...start), suffix]), "normal", 1),
    ).toHaveLength(1);
});

test("fragmented requests use an allowlist and stop after an output failure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, output, outcome } = yield* client(
        (value) => Response.json(value),
        true,
      );
      expect(outcome._tag).toBe("Failure");
      expect(output).toHaveLength(2);
      expect(calls.map((body) => decode(body))).toEqual([
        { jsonrpc, id: 1, method: "initialize" },
        get,
      ]);
    }),
  ));

test("forbidden tools and invalid envelopes close recovery before a fresh-ID read", () =>
  Effect.gen(function* () {
    for (const request of [
      events,
      { ...get, params: { name: events.params.name } },
      { ...get, params: { name: events.params.name, arguments: null } },
      {
        ...get,
        params: { name: events.params.name, arguments: { operation: 42 } },
      },
      { ...get, params: { name: "act_environment" } },
      [events],
    ]) {
      const result = yield* client(
        () => Response.json({}),
        false,
        undefined,
        request,
        "retry",
      );
      expect(result.refused).toBe(true);
      // A batch fails envelope decoding before even initialization can run.
      const batch = Array.isArray(request);
      expect(result.calls).toHaveLength(batch ? 0 : 1);
      expect(result.output[2]).toMatchObject({
        id: 12,
        error: { code: batch ? -32600 : -32003 },
      });
    }
  }).pipe(Effect.runPromise));

test("malformed initialization and tool notifications close recovery before valid initialization", () =>
  Effect.gen(function* () {
    for (const frame of [
      { ...ready, params: null },
      { method: events.method, jsonrpc, params: events.params },
    ]) {
      const result = yield* client(
        () => view(get.id, heldGateway),
        false,
        undefined,
        get,
        "retry",
        { beforeReady: [frame] },
      );
      expect(result.refused).toBe(true);
      if (frame.params === null) {
        // Both frames were buffered. Refuse before even forwarding initialize.
        expect(result.calls).toHaveLength(0);
        expect(result.output[1]).toMatchObject({
          id: null,
          error: { code: -32600 },
        });
        expect(result.output.at(-1)).toMatchObject({
          id: 12,
          error: { code: -32600 },
        });
        continue;
      }
      expect(result.calls).toHaveLength(1);
      expect(result.output[2]).toMatchObject({
        id: 12,
        error: { code: -32003 },
      });
    }
  }).pipe(Effect.runPromise));

test("recovery refusals close shared access before blocked producer cleanup or output", () =>
  Effect.gen(function* () {
    const now = yield* Clock.currentTimeMillis;
    yield* Effect.gen(function* () {
      yield* TestClock.setTime(now);
      for (const failure of ["conflict", "timeout", "mismatch", "malformed"]) {
        const timeout = failure === "timeout";
        const waiting = yield* Latch.make();
        const blocked = yield* Latch.make();
        const resume = yield* Latch.make();
        let cancelled = false;
        let closed = false;
        const pause = (refused: boolean) =>
          Effect.gen(function* () {
            closed = refused;
            yield* blocked.open;
            yield* resume.await;
          });
        const session = yield* client(
          () => {
            waiting.openUnsafe();
            if (failure === "mismatch")
              return view(get.id, {
                ...heldGateway,
                incidentEvidence: heldGateway.evidence,
              });
            if (failure === "malformed")
              return Response.json({ jsonrpc, id: get.id, result: {} });
            if (!timeout)
              return Response.json({
                jsonrpc,
                id: get.id,
                error: { code: -32009, message: "Conflict" },
              });
            return new Response(
              new ReadableStream({
                cancel() {
                  cancelled = true;
                },
              }),
              { headers: { "content-type": "application/json" } },
            );
          },
          false,
          undefined,
          get,
          "retry",
          failure === "conflict" || timeout
            ? { capacity: pause }
            : { join: pause },
        ).pipe(Effect.forkChild);
        yield* waiting.await;
        if (timeout) yield* TestClock.adjust("10 seconds");
        yield* blocked.await;
        const refusedAtBlock = closed;
        yield* resume.open;
        expect(refusedAtBlock).toBe(true);
        const result = yield* Fiber.join(session);
        expect(result.refused).toBe(true);
        expect(cancelled).toBe(timeout);
        expect(result.calls).toHaveLength(3);
        expect(result.output[1]).toMatchObject({
          id: get.id,
          error: { code: failure === "conflict" ? -32009 : -32603 },
        });
        expect(result.output[2]).toMatchObject({
          id: 12,
          error: { code: -32003 },
        });
      }
    }).pipe(Effect.provide(TestClock.layer()));
  }).pipe(Effect.runPromise));

test("a recovery conflict or inconsistent pin closes the session before a fresh-ID retry", () =>
  Effect.gen(function* () {
    const retry = (first: Response) => {
      let sent = false;
      return client(
        () => {
          if (sent) return view(12, heldGateway);
          sent = true;
          return first;
        },
        false,
        undefined,
        get,
        "retry",
      );
    };
    const accepted = yield* retry(view(get.id, heldGateway));
    expect(data(accepted.output[2])).toEqual(heldGateway);
    expect(accepted.calls).toHaveLength(4);
    expect(accepted.refused).toBe(false);
    for (const [first, code] of [
      [
        Response.json({
          id: get.id,
          jsonrpc,
          error: { code: -32009, message: "private-token" },
        }),
        -32009,
      ],
      [
        view(get.id, {
          ...heldGateway,
          incidentEvidence: heldGateway.evidence,
        }),
        -32603,
      ],
    ] as const) {
      const { calls, output, refused } = yield* retry(first);
      expect(refused).toBe(true);
      expect(output[1]).toMatchObject({ error: { code } });
      expect(output[2]).toMatchObject({ id: 12, error: { code: -32003 } });
      expect(calls).toHaveLength(3);
      expect(encode(output)).not.toContain("private-token");
      expect(encode(output)).not.toContain("structuredContent");
    }
  }).pipe(Effect.runPromise));

test("an inconsistent, oversized or private gateway reply cannot reach stdout", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const error = { code: -32003, message: "private-token" };
      const actor = yield* readerIdentity();
      const query = yield* Schema.decodeEffect(PhaseQuery)({
        operation,
      });
      const page = yield* phasePage(actor, directEnvironmentView, query);
      const older = yield* phasePage(
        actor,
        {
          ...directEnvironmentView,
          history: directEnvironmentView.history.slice(2),
        },
        query,
      );
      const resumed = yield* phasePage(actor, directEnvironmentView, {
        ...query,
        after: older.cursor,
      });
      expect(resumed.events).toHaveLength(2);
      const follow = (value: unknown) => {
        let first = true;
        return client(
          (row) => {
            if (!first) return view(events.id, value);
            first = false;
            return Response.json(row);
          },
          false,
          older.cursor,
        );
      };
      expect(data((yield* follow(resumed)).output[3])).toEqual(resumed);
      for (const invalid of [
        { ...resumed, snapshot: { ...directEnvironmentView, history: [] } },
        { ...resumed, events: resumed.events.toReversed() },
        { ...resumed, events: [] },
        { ...resumed, cursor: older.cursor },
        page,
      ]) {
        expect((yield* follow(invalid)).output[3]).toMatchObject({
          error: { code: -32603 },
        });
      }
      for (const valid of [directEnvironmentView, platformEnvironmentView]) {
        let first = true;
        const { output } = yield* client(() => {
          if (!first) return view(events.id, page);
          first = false;
          return view(get.id, valid);
        });
        expect(data(output[2])).toEqual(valid);
        expect(data(output[3])).toEqual(page);
      }
      const held = yield* client(
        () => view(get.id, heldGateway),
        false,
        undefined,
        get,
        true,
      );
      expect(data(held.output[1])).toEqual(heldGateway);
      expect(held.calls).toHaveLength(3);
      for (const [index, id] of [
        [2, events.id],
        [3, 12],
      ] as const)
        expect(held.output[index]).toMatchObject({
          id,
          error: { code: -32003 },
        });
      const expired = yield* client(
        () => view(get.id, heldGateway),
        false,
        undefined,
        get,
        "expire-at-output",
      );
      expect(expired.calls).toHaveLength(3);
      expect(expired.output[1]).toMatchObject({
        id: get.id,
        error: { code: -32003 },
      });
      expect(encode(expired.output)).not.toContain(
        heldGateway.incidentEvidence,
      );
      expect(encode(expired.output)).not.toContain("structuredContent");
      for (const invalid of [
        { ...heldGateway, scope: "foreign/welcome/production" },
        { ...heldGateway, incidentEvidence: heldGateway.evidence },
        { ...heldGateway, current: heldGateway.planId },
        { ...heldGateway, recordedAt: heldGateway.recordedAt + 1 },
        {
          ...heldGateway,
          gateway: {
            ...heldGateway.gateway,
            restored: {
              ...heldGateway.gateway.restored,
              deployment: "59ee3f55-58fe-4ee2-9f1d-1274acb26bf9",
            },
          },
        },
        { ...heldGateway, operator: "private-token" },
        directEnvironmentView,
      ]) {
        const { output } = yield* client(
          () => view(get.id, invalid),
          false,
          undefined,
          get,
          true,
        );
        expect(output[1]).toMatchObject({ error: { code: -32603 } });
        expect(encode(output)).not.toContain("private-token");
        expect(encode(output)).not.toContain("structuredContent");
      }
      const ordinary = yield* client(() => view(get.id, heldGateway));
      expect(ordinary.output[2]).toMatchObject({ error: { code: -32603 } });
      const foreign = {
        ...platformEnvironmentView,
        platform: {
          ...platformRelease,
          target: {
            ...platformRelease.target,
            scope: "foreign/welcome/production",
          },
        },
      };
      const other = yield* phasePage(
        actor,
        yield* Schema.decodeEffect(EnvironmentView)(foreign),
        query,
      );
      const accessDenied = () => Response.json({ jsonrpc, id: 3, error });
      for (const response of [
        () => view(get.id, foreign),
        () => view(events.id, other),
        (row: unknown) => Response.json({ ...fields(row), jsonrpc, id: 4 }),
        () =>
          view(get.id, {
            ...directEnvironmentView,
            scope: "foreign/welcome/production",
          }),
        () => view(events.id, { ...page, operation: "other" }),
        () => view(events.id, { ...page, mode: "resumed" }),
        (row: unknown) => Response.json({ ...fields(row), jsonrpc, error }),
        (row: unknown) =>
          Response.json({ ...fields(row), jsonrpc, data: "private-token" }),
        accessDenied,
        () =>
          Response.json({
            jsonrpc,
            id: 3,
            result: {
              content: [{ type: "text", text: "private-token" }],
              structuredContent: directEnvironmentView,
            },
          }),
        () =>
          Response.json({
            jsonrpc,
            id: 3,
            result: "private-token".repeat(24000),
          }),
        () => new Response("/private/path", { status: 500 }),
      ]) {
        const { output } = yield* client(response);
        expect(output).toHaveLength(4);
        for (const row of output.slice(2)) {
          const { error } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ error: Schema.Struct({ code: Schema.Int }) }),
          )(row);
          expect(error.code).toBe(response === accessDenied ? -32003 : -32603);
        }
        expect(encode(output)).not.toContain("private-token");
        expect(encode(output)).not.toContain("structuredContent");
      }
    }),
  ));

test("an interactive client can wait for initialization and a read before closing stdin", async () => {
  const child = Bun.spawn(command, {
    env: {},
    stdin: "pipe",
    stdout: "pipe",
    stderr: "pipe",
    timeout: 4000,
  });
  const reader = child.stdout.getReader();
  async function next() {
    let text = "";
    while (!text.endsWith("\n")) {
      const { value, done } = await reader.read();
      if (done || text.length > 16384) throw new Error("Missing frame");
      text += Buffer.from(value).toString();
    }
    return decode(text);
  }
  try {
    await child.stdin.write(bytes(initialize));
    await child.stdin.flush();
    expect(await next()).toMatchObject({ id: 1 });
    await child.stdin.write(bytes(ready, get));
    await child.stdin.flush();
    expect(data(await next())).toEqual(directEnvironmentView);
    await child.stdin.end();
    expect((await reader.read()).done).toBe(true);
    expect(await child.exited).toBe(0);
    expect(await new Response(child.stderr).text()).toBe("");
  } finally {
    reader.releaseLock();
    if (child.exitCode === null) child.kill();
  }
});

test("expiry during an events read withholds both snapshot and cursor", () => {
  const result = run(bytes(...start, events), "expire");
  expect(result[1]).toEqual({
    jsonrpc,
    id: events.id,
    error: { code: -32003, message: "Access denied" },
  });
});

test("a coordinator hold remains a conflict without releasing provider detail", () => {
  const results = run(bytes(...start, get, events), "hold");
  expect(results.slice(1)).toEqual(
    [get.id, events.id].map((id) => ({
      jsonrpc,
      id,
      error: {
        code: -32009,
        message: "Environment conflict. Pause and recheck state.",
      },
    })),
  );
});

test("a session accepts no more than 128 frames including notifications", () => {
  const pings = Array.from({ length: 127 }, (_, i) => ({
    jsonrpc,
    id: i + 2,
    method: "ping",
  }));
  const results = run(bytes(...start, ...pings), "normal", 1);
  expect(results).toHaveLength(127);
  expect(results.at(-1)).toEqual({ jsonrpc, id: 127, result: {} });
});

test.each([401, 403, 500, 200])(
  "discarded gateway streams are cancelled before the next request (%i)",
  (status) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let opened = 0;
        let cancelled = 0;
        const order: number[] = [];
        const { output } = yield* client(() => {
          order.push(cancelled);
          opened++;
          return new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                cancelled++;
              },
            }),
            { status, headers: { "content-type": "text/plain" } },
          );
        });
        expect(order).toEqual(status === 401 || status === 403 ? [0] : [0, 1]);
        expect(cancelled).toBe(opened);
        expect(encode(output)).not.toContain("structuredContent");
      }),
    ),
);

test("only a matching denial latches access and its optional data stays private", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const error = {
        code: -32003,
        message: "private-token",
        data: [null, { path: "/private/path" }],
      };
      const { calls, output } = yield* client(() =>
        Response.json({ jsonrpc, id: get.id, error }),
      );
      expect(calls).toHaveLength(2);
      expect(output.slice(2)).toEqual(deniedReads);
      for (const invalid of [
        { jsonrpc, id: 4, error },
        { jsonrpc, id: get.id, error, result: {} },
        { jsonrpc, id: get.id, error: { ...error, extra: true } },
      ]) {
        const rejected = yield* client(() => Response.json(invalid));
        expect(rejected.calls).toHaveLength(3);
        expect(rejected.output[2]).toEqual({
          jsonrpc,
          id: get.id,
          error: { code: -32603, message: "Environment unavailable" },
        });
      }
    }),
  ));

test("a rejected cancellation cannot undo a gateway denial", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let count = 0;
      const { output, calls } = yield* client(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              cancel() {
                count++;
                return Promise.reject(new Error("private-token"));
              },
            }),
            { status: 403 },
          ),
      );
      expect(count).toBe(1);
      expect(calls).toHaveLength(2);
      for (const reply of output.slice(2))
        expect(reply).toMatchObject({ error: { code: -32003 } });
    }),
  ));

test("an overflowing open JSON reply cancels the gateway producer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let count = 0;
      const { output, calls } = yield* client(
        () =>
          new Response(
            new ReadableStream<Uint8Array>({
              start(controller) {
                controller.enqueue(new Uint8Array(256 * 1024 + 1));
              },
              cancel() {
                count++;
              },
            }),
            { headers: { "content-type": "application/json" } },
          ),
      );
      expect(count).toBe(2);
      expect(calls).toHaveLength(3);
      for (const reply of output.slice(2))
        expect(reply).toMatchObject({ error: { code: -32603 } });
    }),
  ));

test("a second read with the same id is refused in the ready phase", () => {
  const output = run(bytes(...start, get, get, events));
  expect(data(output[1])).toEqual(directEnvironmentView);
  expect(output[2]).toEqual({
    id: get.id,
    jsonrpc,
    error: { code: -32600, message: "Invalid request" },
  });
  expect(data(output[3])).toMatchObject({ operation, mode: "snapshot" });
});

test("a timeout interrupts the stalled coordinator before a second read begins", () => {
  const results = run(bytes(...start, get, events), "stall");
  expect(results[1]).toMatchObject({ id: get.id, error: { code: -32603 } });
  expect(data(results[2])).toMatchObject({ operation, mode: "snapshot" });
});

test("capacity timeout ends a session without publishing the waiting frame", () => {
  expect(run(bytes(...start, get, events), "no-reader", 1)).toHaveLength(1);
});

for (const mode of [
  "stall-body",
  "stall-join",
  "stall-error",
  "stall-staging",
  "discard-body",
  "slow-discard",
]) {
  test(`cancel the coordinator stream before starting another read (${mode})`, () => {
    const results = run(bytes(...start, get, events), mode);
    expect(results[1]).toMatchObject({
      id: get.id,
      error: { code: mode === "discard-body" ? -32009 : -32603 },
    });
    expect(data(results[2])).toMatchObject({ operation, mode: "snapshot" });
  });
}

for (const mode of [
  "reject-discard",
  "reject-read",
  "stall-gateway",
  "stall-join-defect",
  "stall-rpc-denial",
  "stall-http-denial",
  "stall-post-defect",
]) {
  test(`stream failure revokes access before a second request (${mode})`, () => {
    const results = run(bytes(...start, get, events), mode);
    expect(results.slice(1)).toEqual(deniedReads);
  });
}

test("an unread response closes before a delayed producer join and the next request", () => {
  const results = run(bytes(...start, get, events), "stall-handoff");
  expect(results[1]).toMatchObject({ id: get.id, error: { code: -32603 } });
  expect(data(results[2])).toMatchObject({ operation, mode: "snapshot" });
});

test("a slow coordinator denial revokes the session before cleanup", () => {
  const results = run(bytes(...start, get, events), "slow-denial");
  expect(results.slice(1)).toEqual(deniedReads);
});

test("tool discovery rejects duplicate or incomplete local definitions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const tool = operations.find((op) => op.name === "get_environment")?.tool;
      if (!tool) throw PlanError.make({ phase: "evidence" });
      for (const tools of [
        [tool, tool],
        [{ name: tool.name }],
        [{ ...tool, description: "private-token" }],
      ]) {
        const { output } = yield* client(
          () => Response.json({ jsonrpc, id: list.id, result: { tools } }),
          false,
          undefined,
          list,
        );
        expect(output[2]).toMatchObject({
          id: list.id,
          error: { code: -32603 },
        });
      }
    }),
  ));

test.each([200, 503])(
  "an errored response cannot allow another gateway call (%i)",
  (status) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const { calls, output } = yield* client(
          () =>
            new Response(
              new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(new Error("private-token"));
                },
              }),
              { status, headers: { "content-type": "application/json" } },
            ),
        );
        expect(calls).toHaveLength(2);
        expect(output.slice(2)).toHaveLength(2);
        for (const result of output.slice(2))
          expect(result).toMatchObject({ error: { code: -32003 } });
      }),
    ),
);

test("an unexpected post defect ends gateway access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, output } = yield* client(() => {
        throw new Error("private-token");
      });
      expect(calls).toHaveLength(2);
      for (const result of output.slice(2))
        expect(result).toMatchObject({ error: { code: -32003 } });
    }),
  ));

test("an unavailable environment drops gateway detail and permits another read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, output } = yield* client(() =>
        Response.json({
          jsonrpc,
          id: get.id,
          error: { code: -32004, message: "private-token" },
        }),
      );
      expect(calls).toHaveLength(3);
      expect(output[2]).toEqual({
        jsonrpc,
        id: get.id,
        error: { code: -32004, message: "Environment unavailable" },
      });
    }),
  ));

test("a failed stdout mirror stops before dispatching a staged request", () => {
  expect(run(bytes(...start, get, events), "mirror-failure")).toHaveLength(1);
});

test("a reply that fits only without the terminating LF falls back to one complete error", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reply = (length: number) => {
        const view = {
          ...directEnvironmentView,
          blockers: ["x".repeat(length)],
        };
        return encode({
          jsonrpc,
          id: get.id,
          result: {
            content: [{ type: "text", text: encode(view) }],
            structuredContent: view,
          },
        });
      };
      // Each extra byte appears in both result representations.
      const fill = (256 * 1024 - reply(0).length) / 2;
      const run = (n: number) =>
        client(
          () =>
            new Response(reply(n), {
              headers: { "content-type": "application/json" },
            }),
        );
      expect(reply(fill)).toHaveLength(256 * 1024);
      expect((yield* run(fill - 1)).output[2]).toHaveProperty("result");
      expect((yield* run(fill)).output[2]).toEqual({
        jsonrpc,
        id: get.id,
        error: { code: -32603, message: "Environment unavailable" },
      });
    }),
  ));

test("operator discovery uses an object schema and leaves ordinary environment discovery unchanged", () =>
  Effect.gen(function* () {
    for (const { tool } of operations) {
      expect(tool.inputSchema).toMatchObject({ type: "object" });
      expect(tool.outputSchema).toMatchObject({ type: "object" });
    }
    const op = operations.find((op) => op.name === "get_environment");
    if (!op) return yield* Effect.die("Missing environment operation");
    const tool = environmentTool(op.tool, true);
    for (const [actual, type] of [
      [op.tool.outputSchema, EnvironmentView],
      [tool.outputSchema, HeldGateway],
    ] as const) {
      const { schema, definitions } = Schema.toJsonSchemaDocument(type, {
        onExcessProperty: "error",
      });
      expect(actual).toEqual({ ...schema, $defs: definitions });
    }
    const respond = () =>
      Response.json({ jsonrpc, id: list.id, result: { tools: [tool] } });
    const scoped = yield* client(respond, false, undefined, list, true);
    expect(scoped.output[1]).toMatchObject({ result: { tools: [tool] } });
    for (const tools of [
      [tool, { name: "apply_project_config" }],
      [tool, op.tool],
      [],
    ]) {
      const mixed = yield* client(
        () => Response.json({ jsonrpc, id: list.id, result: { tools } }),
        false,
        undefined,
        list,
        true,
      );
      expect(mixed.output[1]).toMatchObject({ error: { code: -32603 } });
    }
    const mixed = yield* client(respond, false, undefined, list);
    expect(mixed.output[2]).toMatchObject({ error: { code: -32603 } });
  }).pipe(Effect.runPromise));
