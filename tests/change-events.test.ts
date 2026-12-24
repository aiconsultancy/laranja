import { expect, test } from "bun:test";

import { type Brand, Schema } from "effect";

import { EventCursor, EventPage } from "../src/hosts/change-events.ts";
import { ChangeSequence, Comparison } from "../src/hosts/hosted-change.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { fixture, owner, policy, sign } from "./site-fixture.ts";

export type EventViewContract<
  T extends Brand.Brand<"ChangeViewDigest"> =
    typeof EventCursor.Type.viewDigest,
> = T;
export type StreamContract<
  T extends Brand.Brand<"ChangeStreamId"> = NonNullable<
    typeof EventCursor.Type.streamId
  >,
> = T;
const { scope, proposal, proposalDigest } = comparison;
const { changeId } = proposal;
const change = {
  scope,
  changeId,
  proposals: [{ proposal, proposalDigest }],
  legacyImports: [],
  candidates: [candidate],
  evidence: [],
  selections: [],
};
const unwrap = Schema.decodeUnknownSync(
  Schema.Struct({ result: Schema.Struct({ structuredContent: EventPage }) }),
);
const query = (after?: unknown) => ({
  jsonrpc: "2.0",
  method: "tools/call",
  id: 2,
  params: { name: "read_change_events", arguments: { changeId, after } },
});
test("a reconnect delivers only new decisions, reloads across a source gap and denies revoked readers", async () => {
  const { env, call, values } = fixture();
  const agent = await sign("");
  const configured = { ...policy, changeScope: scope };
  env.ACCESS_POLICY = JSON.stringify(configured);
  const next = async (after?: typeof EventCursor.Type) => {
    const reply = await call("/p/mcp", query(after), agent, false);
    expect(reply.status).toBe(200);
    expect(reply.headers.get("cache-control")).toBe("no-store");
    return unwrap(await reply.json()).result.structuredContent;
  };
  const write = async (body: unknown, token = owner) => {
    const response = await call("/p/change", body, token);
    expect(response.status).toBe(200);
    return Schema.decodeUnknownSync(Comparison)(await response.json());
  };
  const synced = await write({ action: "sync", expected: 0, change });
  const start = await next();
  expect(start.mode).toBe("snapshot");
  expect(start.snapshot?.sequence).toBe(ChangeSequence.make(1));
  const cursor = start.cursor;
  expect(Schema.encodeSync(EventCursor)(cursor)).toEqual(cursor);
  for (const invalid of [
    { sequence: -1 },
    { viewDigest: "bad" },
    { streamId: "bad" },
    { action: "approve" },
  ]) {
    const reply = await call(
      "/p/mcp",
      query({ ...cursor, ...invalid }),
      agent,
      false,
    );
    expect(await reply.json()).toMatchObject({ error: { code: -32602 } });
  }
  const decision = {
    changeId,
    candidateId: candidate.candidateId,
    reason: "Read the page",
  };
  const approved = await write({
    ...decision,
    action: "approve",
    expected: 1,
    review: synced.review,
  });
  await write(
    { ...decision, action: "select", expected: 2, review: approved.review },
    agent,
  );
  const before = new Map(values);
  const resumed = await next(cursor);
  expect(resumed.mode).toBe("decisions");
  expect(resumed.events.map((e) => [e.action, e.sequence])).toEqual([
    ["approve", ChangeSequence.make(2)],
    ["select", ChangeSequence.make(3)],
  ]);
  expect(resumed.snapshot?.selection?.current).toBe(true);
  expect(await next(cursor)).toEqual(resumed);
  expect(await next(resumed.cursor)).toMatchObject({
    mode: "current",
    events: [],
  });
  expect(
    (await next({ ...cursor, sequence: ChangeSequence.make(9) })).mode,
  ).toBe("snapshot");
  expect(
    (
      await next({
        ...cursor,
        scope: {
          ...scope,
          projectId:
            EventCursor.fields.scope.fields.projectId.make("different"),
        },
      })
    ).mode,
  ).toBe("snapshot");
  expect(values).toEqual(before);
  await write({
    action: "sync",
    expected: 3,
    change: {
      ...change,
      candidates: [{ ...candidate, generation: 2, revision: "d".repeat(40) }],
    },
  });
  const gap = await next(resumed.cursor);
  expect(gap.mode).toBe("snapshot");
  expect(gap.snapshot?.selection?.current).toBe(false);
  expect(gap.events).toEqual([]);
  env.ACCESS_POLICY = JSON.stringify({
    ...configured,
    members: policy.members.map((m) =>
      m.principal === "service:bot.access" ? { ...m, team: "review" } : m,
    ),
  });
  const restricted = await next(gap.cursor);
  expect(restricted.mode).toBe("snapshot");
  expect(restricted.snapshot?.settings?.canSelect).toBe(false);
  expect(restricted.cursor.sequence).toBe(gap.cursor.sequence);
  env.ACCESS_POLICY = JSON.stringify({
    ...configured,
    members: policy.members.filter((m) => m.principal !== "service:bot.access"),
  });
  const denied = await call("/p/mcp", query(gap.cursor), agent, false);
  expect(denied.status).toBe(403);
  expect(await denied.text()).not.toContain(decision.reason);
});

test("replacing Access starts a different event stream for the same project and proposal", async () => {
  const { env, call } = fixture();
  const read = async (token: string, after?: typeof EventCursor.Type) => {
    const response = await call("/p/mcp", query(after), token, false);
    return unwrap(await response.json()).result.structuredContent;
  };
  const report = async (token: string) => {
    const response = await call(
      "/p/change",
      { action: "sync", expected: 0, change },
      token,
    );
    expect(response.status).toBe(200);
    return Schema.decodeUnknownSync(Comparison)(await response.json());
  };
  env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
  await report(owner);
  const previous = await read(owner);
  const audience = "e".repeat(64);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    changeScope: scope,
    audience,
  });
  const replacement = await sign("owner", { aud: [audience] });
  const current = await report(replacement);
  const approved = await call(
    "/p/change",
    {
      action: "approve",
      candidateId: candidate.candidateId,
      changeId,
      expected: 1,
      review: current.review,
      reason: "Checked in new application",
    },
    replacement,
  );
  expect(approved.status).toBe(200);
  const resumed = await read(replacement, previous.cursor);
  expect(resumed.mode).toBe("snapshot");
  expect(resumed.events).toEqual([]);
  expect(resumed.snapshot?.history).toHaveLength(1);
  expect(Schema.is(EventPage)({ ...resumed, mode: "decisions" })).toBe(false);
  expect(Schema.is(EventPage)({ ...resumed, mode: "current" })).toBe(false);
});
