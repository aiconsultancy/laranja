import { expect, test } from "bun:test";

import { Effect } from "effect";

import type { ChangeCall } from "../src/hosts/hosted-change.ts";
import { mcp } from "../src/hosts/mcp.ts";
import { comparison, decision } from "./hosted-client-fixture.ts";

const request = (method: string, params?: unknown) =>
  new Request("https://gateway.example.org/p/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const call = (name: string, args: unknown) =>
  request("tools/call", { name, arguments: args });
const dispatch = (incoming: Request, change?: ChangeCall) =>
  Effect.runPromise(
    mcp(incoming, Effect.succeed([]), undefined, undefined, undefined, change),
  );

test("MCP discovers the hosted comparison and decision schemas when enabled", async () => {
  const unused: ChangeCall = () =>
    Effect.die("Discovery does not run a command");
  const enabled = await dispatch(request("tools/list"), unused);
  expect(await enabled.json()).toMatchObject({
    result: {
      tools: [
        { name: "list_previews" },
        {
          name: "compare_change",
          annotations: { readOnlyHint: true },
          inputSchema: { required: ["changeId"], additionalProperties: false },
          outputSchema: { type: "object" },
        },
        {
          name: "approve_candidate",
          annotations: { readOnlyHint: false },
          inputSchema: {
            required: [
              "changeId",
              "expected",
              "review",
              "candidateId",
              "reason",
            ],
            additionalProperties: false,
          },
        },
        { name: "select_candidate", annotations: { readOnlyHint: false } },
        { name: "read_change_events", annotations: { readOnlyHint: true } },
      ],
    },
  });
  const disabled = await dispatch(request("tools/list"));
  expect(await disabled.json()).toMatchObject({
    result: { tools: [{ name: "list_previews" }] },
  });
});

test("MCP forwards the exact reviewed candidate and returns the shared comparison", async () => {
  const received: Parameters<ChangeCall>[0][] = [];
  const change: ChangeCall = (input) =>
    Effect.sync(() => {
      received.push(input);
      return comparison;
    });
  const query = { changeId: decision.changeId };
  for (const [name, args] of [
    ["compare_change", query],
    ["approve_candidate", decision],
    ["select_candidate", decision],
  ] as const) {
    const response = await dispatch(call(name, args), change);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        content: [{ type: "text", text: JSON.stringify(comparison) }],
        structuredContent: comparison,
      },
    });
    expect(response.headers.get("Cache-Control")).toBe("no-store");
  }
  expect(received).toEqual([
    query,
    { ...decision, action: "approve" },
    { ...decision, action: "select" },
  ]);
});

test("MCP refuses malformed and unauthorised commands and reports stale decisions", async () => {
  const unused: ChangeCall = () =>
    Effect.die("Invalid arguments must never run a command");
  for (const args of [
    { ...decision, actor: "user:spoofed" },
    { ...decision, review: undefined },
    { ...decision, expected: "1" },
  ]) {
    const invalid = await dispatch(call("approve_candidate", args), unused);
    expect(await invalid.json()).toMatchObject({ error: { code: -32602 } });
  }
  const disabled = await dispatch(
    call("compare_change", { changeId: decision.changeId }),
  );
  expect(await disabled.json()).toMatchObject({ error: { code: -32003 } });
  for (const [status, code, message] of [
    [403, -32003, "Access denied"],
    [404, -32004, "Change unavailable"],
    [
      409,
      -32009,
      "The hosted decision was refused. Run compare_change to check the current review, sequence and blockers.",
    ],
  ] as const) {
    const refused = await dispatch(call("select_candidate", decision), () =>
      Effect.fail(new Response("private failure detail", { status })),
    );
    expect(await refused.json()).toMatchObject({
      error: { code, message },
    });
  }
});
