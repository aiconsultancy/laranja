import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Handover } from "../src/hosts/handover.ts";
import { mcp } from "../src/hosts/mcp.ts";

const origin = "https://preview.example.com";
const request = (method: string, params?: unknown) =>
  new Request(origin + "/p/mcp", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
const call = (args?: unknown) =>
  request("tools/call", { name: "release_handover", arguments: args });
const key = "a".repeat(32);
const candidateHead = "b".repeat(40);
const evidence = "c".repeat(64);
const snapshot = {
  previews: [
    {
      changeId: "CH-12",
      version: 1,
      proposalDigest: "d".repeat(64),
      head: "e".repeat(40),
      root: ".",
      key,
      artifactDigest: "f".repeat(64),
      expires: 1797776100000,
      url: origin + "/p/" + key + "/",
      evidence: { id: evidence, candidateHead },
      outcome: "unknown",
      blockers: [],
      nextActions: ["review-outcome", "promote"],
      promotion: {
        action: "promote",
        key,
        evidence,
        candidateHead,
        generation: 0,
      },
    },
  ],
  production: {
    generation: 0,
    current: null,
    previous: null,
    rollbackEligible: false,
  },
  observation: "unknown",
};

test("release_handover advertises a read-only tool and returns the shared payload", async () => {
  const active = Effect.die("Release handover uses its own snapshot");
  const handover = Schema.decodeUnknownSync(Handover)(snapshot);
  let reads = 0;
  const read = Effect.sync(() => {
    reads++;
    return handover;
  });
  const dispatch = (incoming: Request) =>
    Effect.runPromise(mcp(incoming, active, undefined, undefined, read));

  const discovery = await dispatch(request("tools/list"));
  expect(await discovery.json()).toMatchObject({
    result: {
      tools: [
        { name: "list_previews" },
        {
          name: "release_handover",
          annotations: { readOnlyHint: true, openWorldHint: false },
          inputSchema: { type: "object", additionalProperties: false },
          outputSchema: { type: "object" },
        },
      ],
    },
  });
  const invalid = await dispatch(call({ action: "promote" }));
  expect(await invalid.json()).toMatchObject({ error: { code: -32602 } });
  expect(reads).toBe(0);

  const response = await dispatch(call({}));
  expect(await response.json()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    result: {
      content: [{ type: "text", text: JSON.stringify(snapshot) }],
      structuredContent: snapshot,
    },
  });
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  expect(reads).toBe(1);
});

test("release_handover keeps unauthorised and unavailable snapshots private", async () => {
  const active = Effect.succeed([]);
  const discovery = await Effect.runPromise(mcp(request("tools/list"), active));
  expect(await discovery.text()).not.toContain("release_handover");
  const denied = await Effect.runPromise(mcp(call(), active));
  expect(await denied.json()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32003, message: "Access denied" },
  });

  const unavailable = await Effect.runPromise(
    mcp(call(), active, undefined, undefined, Effect.fail("private detail")),
  );
  expect(await unavailable.json()).toEqual({
    jsonrpc: "2.0",
    id: 1,
    error: { code: -32603, message: "Release handover unavailable" },
  });
});
