import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { mcp } from "../src/hosts/mcp.ts";
import { Receipt } from "../src/hosts/release.ts";

const endpoint = "https://preview.example.com/p/mcp";
const receipt = Schema.decodeSync(Receipt)({
  changeId: "github-welcome",
  version: 1,
  proposalDigest: "a".repeat(64),
  artifactDigest: "b".repeat(64),
  head: "c".repeat(40),
  key: "d".repeat(32),
  root: ".",
  expires: 1797776100000,
});
const source = { repository: "https://github.com/Example/Welcome" };
const importCall = {
  jsonrpc: "2.0",
  method: "tools/call",
  params: { name: "import_preview", arguments: source },
};

function request(message: unknown, init?: RequestInit) {
  return new Request(endpoint, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(message),
    ...init,
  });
}

test("MCP advertises and dispatches import_preview only with a publisher", async () => {
  const active = Effect.succeed([]);
  const discovery = () =>
    request({ jsonrpc: "2.0", method: "tools/list", id: 1 });
  const call = () => request({ ...importCall, id: "import" });
  const publish = (input: unknown) =>
    Effect.sync(() => {
      expect(input).toEqual(source);
      return receipt;
    });
  const disabled = await Effect.runPromise(mcp(discovery(), { active }));
  expect(await disabled.text()).not.toContain("import_preview");
  const unavailable = await Effect.runPromise(mcp(call(), { active }));
  expect(await unavailable.text()).toContain("-32602");

  const enabled = await Effect.runPromise(
    mcp(discovery(), { active, publish }),
  );
  expect(await enabled.json()).toMatchObject({
    result: {
      tools: [
        { name: "list_previews" },
        {
          name: "import_preview",
          inputSchema: {
            type: "object",
            properties: {
              repository: { type: "string", minLength: 1, maxLength: 160 },
              root: { type: "string", minLength: 1, maxLength: 512 },
            },
            required: ["repository"],
            additionalProperties: false,
          },
        },
      ],
    },
  });
  const response = await Effect.runPromise(mcp(call(), { active, publish }));
  const structuredContent = {
    previews: [
      {
        ...receipt,
        url: "https://preview.example.com/p/" + receipt.key + "/",
        nextAction: "review-outcome",
      },
    ],
  };
  expect(await response.json()).toEqual({
    jsonrpc: "2.0",
    id: "import",
    result: {
      content: [{ type: "text", text: JSON.stringify(structuredContent) }],
      structuredContent,
    },
  });
  expect(response.headers.get("cache-control")).toBe("no-store");
});

test("MCP import only dispatches valid requests with IDs and allowed transport", async () => {
  let published = 0;
  const dispatch = (incoming: Request) =>
    Effect.runPromise(
      mcp(incoming, {
        active: Effect.succeed([]),
        publish: () =>
          Effect.sync(() => {
            published++;
            return receipt;
          }),
      }),
    );
  expect((await dispatch(request(importCall))).status).toBe(202);
  expect(
    (
      await dispatch(
        request(
          { ...importCall, id: 1 },
          {
            headers: {
              origin: "https://other.example.com",
              "content-type": "application/json",
            },
          },
        ),
      )
    ).status,
  ).toBe(403);
  for (const params of [
    { name: "import_preview" },
    { name: "import_preview", arguments: { root: "." } },
    { name: "import_preview", arguments: { repository: "" } },
    { name: "import_preview", arguments: { repository: "a".repeat(161) } },
    { name: "import_preview", arguments: { ...source, root: "" } },
    { name: "import_preview", arguments: { ...source, root: "a".repeat(513) } },
    { name: "import_preview", arguments: { ...source, root: null } },
    { name: "import_preview", arguments: { ...source, action: "promote" } },
    { ...importCall.params, action: "promote" },
  ]) {
    const response = await dispatch(request({ ...importCall, id: 1, params }));
    expect(await response.text()).toContain("-32602");
  }
  expect(published).toBe(0);
});

test("MCP import reports safe tool errors for source and storage failures", async () => {
  for (const [status, hint] of [
    [400, "repository"],
    [403, "try again"],
    [422, "index.html"],
    [409, "try again"],
    [503, "try again"],
    [424, "try again"],
    [429, "try again"],
  ] as const) {
    const response = await Effect.runPromise(
      mcp(request({ ...importCall, id: 1 }), {
        active: Effect.succeed([]),
        publish: () =>
          Effect.fail(new Response("private failure detail", { status })),
      }),
    );
    expect(response.status).toBe(200);
    const body = await response.text();
    expect(body).toContain('"isError":true');
    expect(body).toContain(hint);
    expect(body).not.toContain("private failure detail");
    expect(body).not.toContain("structuredContent");
    expect(body).not.toContain("_meta");
  }
});

test("MCP import reports GitHub refusal and rate limits without replay or provider details", async () => {
  for (const [reason, text] of [
    [
      "github-rate-limit",
      "GitHub rate-limited the import. Wait for GitHub's rate limit to reset before trying again.",
    ],
    [
      "github-refused",
      "GitHub refused the import request. Confirm the repository is public or try again later.",
    ],
  ] as const) {
    let attempts = 0;
    const response = await Effect.runPromise(
      mcp(request({ ...importCall, id: 1 }), {
        active: Effect.succeed([]),
        publish: () =>
          Effect.gen(function* () {
            attempts++;
            return yield* Effect.fail(reason);
          }),
      }),
    );
    expect(attempts).toBe(1);
    expect(response.status).toBe(200);
    expect(response.headers.has("Retry-After")).toBe(false);
    expect(response.headers.has("X-Provider-Detail")).toBe(false);
    expect(await response.json()).toEqual({
      jsonrpc: "2.0",
      id: 1,
      result: {
        isError: true,
        content: [{ type: "text", text }],
        _meta: { "laranja/importFailure": reason },
      },
    });
  }
});
