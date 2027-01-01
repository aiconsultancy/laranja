import { expect, test } from "bun:test";

import { Schema } from "effect";

import { Handover } from "../src/hosts/handover.ts";
import { Generation, Promote, State } from "../src/release/index.ts";
import { fixture, owner, policy, sign } from "./site-fixture.ts";

const handover = Schema.decodeUnknownSync(
  Schema.Struct({ result: Schema.Struct({ structuredContent: Handover }) }),
);
const release = Schema.decodeUnknownSync(
  Schema.Struct({ result: Schema.Struct({ structuredContent: State }) }),
);

function installation() {
  const site = fixture();
  const invoke = async (
    name: string,
    args: unknown,
    token = owner,
  ): Promise<unknown> => {
    const response = await site.call(
      "/p/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      token,
      false,
    );
    expect(response.status).toBe(200);
    expect(response.headers.get("cache-control")).toBe("no-store");
    return response.json();
  };
  return { ...site, invoke };
}

test("MCP promotes the reviewed offer and restores the previous bytes through the shared release writer", async () => {
  const { call, send, verified, invoke, env } = installation();
  const first = await verified("live", 0);
  expect((await send(first.promote)).status).toBe(200);
  const next = await verified("candidate", 1);
  const agent = await sign("");
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [
      ...policy.members,
      { principal: "service:bot.access", team: "ops" },
    ],
  });
  const view = handover(await invoke("release_handover", {}, agent)).result
    .structuredContent;
  expect(await (await call("/p/handover", undefined, agent)).json()).toEqual(
    view,
  );
  const offer = view.previews.find((p) => p.key === next.key)?.promotion;
  if (!offer) throw new Error("Missing verified promotion offer");
  expect(offer).toEqual(Schema.decodeUnknownSync(Promote)(next.promote));
  const { action: _action, ...args } = offer;
  const promoted = release(await invoke("promote_preview", args, agent)).result
    .structuredContent;
  expect(promoted).toEqual({
    generation: Generation.make(2),
    current: next.artifactDigest,
    currentEvidence: offer.evidence,
    previous: first.artifactDigest,
    previousEvidence: first.promote.evidence,
  });
  expect(await (await send({ action: "status" })).json()).toEqual(promoted);
  expect(await (await call("/")).text()).toBe("candidate");
  expect(await (await call("/p/")).text()).toContain("Confirm rollback");
  expect(await invoke("promote_preview", args, agent)).toMatchObject({
    error: { code: -32009 },
  });
  expect((await send(next.promote)).status).toBe(409);

  const rollback = { generation: promoted.generation };
  env.ACCESS_POLICY = JSON.stringify(policy);
  expect(await invoke("rollback_release", rollback, agent)).toMatchObject({
    error: { code: -32003 },
  });
  const operator = await sign("prod");
  const restored = release(await invoke("rollback_release", rollback, operator))
    .result.structuredContent;
  expect(restored).toEqual({
    generation: Generation.make(3),
    current: first.artifactDigest,
    currentEvidence: first.promote.evidence,
    previous: null,
  });
  expect(await invoke("rollback_release", rollback, operator)).toMatchObject({
    error: { code: -32009 },
  });
  expect(await (await send({ action: "status" })).json()).toEqual(restored);
  expect(await (await call("/")).text()).toBe("live");
  expect(await (await call("/p/")).text()).not.toContain(
    "Restore the previous release?",
  );
});

test("MCP enforces the same team, verifier and revision checks as the release command", async () => {
  const { verified, invoke, send, call, env, values } = installation();
  const { promote } = await verified("candidate", 0);
  const { action: _action, ...args } = promote;
  const notification = await call("/p/mcp", {
    jsonrpc: "2.0",
    method: "tools/call",
    params: { name: "promote_preview", arguments: args },
  });
  expect(notification.status).toBe(202);
  expect(values.has("release")).toBe(false);
  for (const token of [
    await sign("reader"),
    await sign(""),
    await sign("prod"),
  ]) {
    expect((await send(promote, token)).status).toBe(403);
    expect(await invoke("promote_preview", args, token)).toMatchObject({
      error: { code: -32003 },
    });
  }
  const mismatch = { ...args, candidateHead: "0".repeat(40) };
  expect((await send({ action: "promote", ...mismatch })).status).toBe(412);
  expect(await invoke("promote_preview", mismatch)).toMatchObject({
    error: { code: -32012 },
  });
  env.ACCESS_POLICY = JSON.stringify({ ...policy, verifiers: [] });
  expect((await send(promote)).status).toBe(403);
  expect(await invoke("promote_preview", args)).toMatchObject({
    error: { code: -32003 },
  });
  expect(values.has("release")).toBe(false);
});

test("MCP reports an uncertain release write and a fresh handover recovers the committed result", async () => {
  const { verified, invoke, env } = installation();
  const candidate = await verified("committed", 0);
  const { action: _action, ...args } = candidate.promote;
  const put = env.STORE.put.bind(env.STORE);
  let attempts = 0;
  env.STORE.put = async (key, body, options) => {
    const result = await put(key, body, options);
    if (key !== "release") return result;
    attempts++;
    throw new Error("private storage detail");
  };
  const lost = await invoke("promote_preview", args);
  expect(lost).toMatchObject({ error: { code: -32603 } });
  const reply = JSON.stringify(lost);
  expect(reply).toContain("release_handover");
  expect(reply).not.toContain("private storage detail");
  const production = handover(await invoke("release_handover", {})).result
    .structuredContent.production;
  expect(production.current).toBe(candidate.artifactDigest);
  expect(production.currentEvidence).toBe(args.evidence);
  expect(production.generation).toBe(Generation.make(1));
  expect(await invoke("promote_preview", args)).toMatchObject({
    error: { code: -32009 },
  });
  expect(attempts).toBe(1);
});
