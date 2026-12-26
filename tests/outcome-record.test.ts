import { expect, test } from "bun:test";

import { Effect, Result, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { environmentBinding } from "../src/hosts/environment-binding.ts";
import { releaseServingByHeader } from "../src/hosts/environment-contract.ts";
import { outcomeRecords } from "../src/hosts/outcome-record.ts";
import { readProjectRelease } from "../src/hosts/production-release.ts";
import { isProjectCommand } from "../src/hosts/project-cli.ts";
import { Proposal } from "../src/preview-plan/index.ts";
import { State } from "../src/release/index.ts";
import {
  acceptOutcome,
  getOutcome,
  mcpOutcome,
  outcomeClients,
  recordOutcome,
} from "./outcome-client-fixture.ts";
import {
  draft,
  epoch,
  goal,
  hour,
  publisher,
  reader,
  scope,
  scopedPolicy,
  studio,
  window,
} from "./outcome-studio-fixture.ts";
import { authorize, owner, sign, worker } from "./site-fixture.ts";

const outcomeKeys = (values: ReadonlyMap<string, string>) =>
  Array.from(values.keys()).filter((key) => key.startsWith("outcomes/"));

test("the signed outcome operators agree on C-24 and retain its acceptance after rollback", async () => {
  const site = studio();
  const client = outcomeClients(site);
  const previous = await site.promote({ ...draft, changeId: "C-23" }, 0);
  const { release, receipt } = await site.promote(draft, 1);
  expect(isProjectCommand("outcome")).toBe(true);
  const initial = await client.project(getOutcome, release, publisher);
  expect(initial.status).toBe(200);
  expect(initial.headers.get("Cache-Control")).toBe("no-store");
  const view: unknown = await initial.json();
  expect(view).toMatchObject({
    assessment: { status: "unknown" },
    measurement: null,
    canRecord: true,
    canAccept: false,
  });
  expect(mcpOutcome(await client.mcp(getOutcome, release, publisher))).toEqual(
    view,
  );
  expect(await client.cli("get", release, publisher, false)).toEqual(
    Result.succeed(view),
  );

  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_200 };
  const recorded = await client.cli("record", input, publisher);
  expect(recorded).toMatchObject({
    _tag: "Success",
    success: {
      context: {
        owner: draft.owner,
        pin: {
          ...release,
          version: draft.version,
          revision: receipt.head,
          proposalDigest: receipt.proposalDigest,
        },
      },
      observation: {
        observedAt: input.observedAt,
        valueBasisPoints: input.valueBasisPoints,
      },
      recordedBy: "service:bot.access",
    },
  });
  expect(recorded).toEqual(
    Result.succeed(
      mcpOutcome(await client.mcp(recordOutcome, input, publisher)),
    ),
  );
  const before = mcpOutcome(await client.mcp(getOutcome, release));
  expect(before).toMatchObject({
    assessment: {
      status: "missed",
      percentagePointChange: 2,
      relativePercent: { numerator: 4, denominator: 1 },
    },
    canRecord: false,
    canAccept: true,
  });
  expect(
    mcpOutcome(await client.mcp(getOutcome, release, reader)),
  ).toMatchObject({ canRecord: false, canAccept: false });
  const rollback = await site.send({
    action: "rollback",
    generation: release.generation,
  });
  expect(rollback.status).toBe(200);
  expect(await rollback.json()).toMatchObject({
    current: previous.release.release,
  });
  const decision = {
    ...input,
    reason: "Keep the release and investigate the remaining drop-off",
  };
  const accepted = mcpOutcome(await client.mcp(acceptOutcome, decision));
  expect(accepted).toMatchObject({
    acceptance: { actor: "user:owner", reason: decision.reason },
  });
  expect(await client.cli("accept", decision)).toEqual(
    Result.succeed(accepted),
  );
  expect(
    await client.mcp(acceptOutcome, decision, await sign("approver")),
  ).toMatchObject({ error: { code: -32009 } });
  const saved = await client.project(getOutcome, release, reader);
  expect(saved.status).toBe(200);
  const retained: unknown = await saved.json();
  expect(retained).toMatchObject({
    assessment: {
      status: "missed",
      percentagePointChange: 2,
      relativePercent: { numerator: 4, denominator: 1 },
      acceptance: { actor: "user:owner", reason: decision.reason },
    },
    canRecord: false,
    canAccept: false,
  });
  expect(mcpOutcome(await client.mcp(getOutcome, release, reader))).toEqual(
    retained,
  );
  expect(await client.cli("get", release, reader)).toEqual(
    Result.succeed(retained),
  );
  expect(outcomeKeys(site.values)).toHaveLength(2);
});

test("outcome tools enforce production and preview grants and preserve operation errors", async () => {
  const site = studio();
  const client = outcomeClients(site);
  const { release } = await site.promote(draft, 0);
  const previewOnly = await sign("reader");
  const productionOnly = await sign("prod-only");
  site.env.ACCESS_POLICY = JSON.stringify({
    ...scopedPolicy,
    members: [
      ...scopedPolicy.members,
      { principal: "user:prod-only", team: "prod" },
    ],
  });
  expect(await client.tools(owner)).toEqual([
    acceptOutcome,
    getOutcome,
    recordOutcome,
  ]);
  expect(await client.tools(publisher)).toEqual([getOutcome, recordOutcome]);
  expect(await client.tools(reader)).toEqual([getOutcome]);
  for (const token of [previewOnly, productionOnly]) {
    expect((await client.project(getOutcome, release, token)).status).toBe(403);
  }
  expect(await client.tools(previewOnly)).toEqual([]);
  expect(await client.mcp(getOutcome, release, previewOnly)).toMatchObject({
    error: { code: -32003 },
  });
  expect(
    (
      await site.call(
        "/p/mcp",
        {
          jsonrpc: "2.0",
          id: 1,
          method: "tools/list",
        },
        productionOnly,
      )
    ).status,
  ).toBe(403);
  expect((await client.project(getOutcome, release, owner, false)).status).toBe(
    403,
  );
  expect((await client.project(getOutcome, release, "")).status).toBe(403);
  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_200 };
  const decision = { ...input, reason: "Accept the shortfall" };
  expect((await client.project(recordOutcome, input, reader)).status).toBe(403);
  expect(await client.cli("record", input, reader)).toMatchObject({
    _tag: "Failure",
    failure: { phase: "access" },
  });
  expect(await client.mcp(acceptOutcome, decision, publisher)).toMatchObject({
    error: { code: -32003 },
  });
  expect(
    await client.mcp(acceptOutcome, { ...decision, actor: "user:owner" }),
  ).toMatchObject({ error: { code: -32602 } });
  const spoofed = { ...input, recordedBy: "user:owner" };
  expect((await client.project(recordOutcome, spoofed, publisher)).status).toBe(
    400,
  );
  expect(await client.mcp(recordOutcome, spoofed, publisher)).toMatchObject({
    error: { code: -32602 },
  });
  expect(await client.cli("record", spoofed, publisher)).toMatchObject({
    _tag: "Failure",
    failure: { phase: "arguments" },
  });
  expect(outcomeKeys(site.values)).toHaveLength(0);

  const wrongRelease = { ...release, generation: release.generation + 1 };
  expect((await client.project(getOutcome, wrongRelease)).status).toBe(404);
  expect(await client.mcp(getOutcome, wrongRelease)).toMatchObject({
    error: { code: -32004 },
  });
  const saved = await client.project(recordOutcome, input, publisher);
  expect(saved.status).toBe(200);
  expect((await client.project(recordOutcome, input, owner)).status).toBe(409);
  expect(await client.mcp(recordOutcome, input, owner)).toMatchObject({
    error: { code: -32009 },
  });
  expect(
    await client.cli(
      "record",
      { ...input, valueBasisPoints: 5_201 },
      publisher,
    ),
  ).toMatchObject({ _tag: "Failure", failure: { phase: "conflict" } });
  expect(outcomeKeys(site.values)).toHaveLength(1);

  for (const key of outcomeKeys(site.values)) site.values.set(key, "damaged");
  expect((await client.project(getOutcome, release)).status).toBe(503);
  expect(await client.mcp(getOutcome, release)).toMatchObject({
    error: { code: -32603 },
  });
  expect(await client.cli("get", release)).toMatchObject({
    _tag: "Failure",
    failure: { phase: "release" },
  });
});

test("C-24 keeps the released proposal, shortfall and authorised acceptance after rollback", async () => {
  const { env, values, send, promote, session, source, select } = studio();
  const { outcomeGoal: _unused, ...legacyDraft } = draft;
  const previous = await promote({ ...legacyDraft, changeId: "C-23" }, 0);
  const writer = await session(publisher);
  const admin = await session();
  const viewer = await session(reader);
  await expect(
    Effect.runPromise(viewer.get(previous.release)),
  ).rejects.toMatchObject({ reason: "missing" });
  const { release, receipt, verified } = await promote(draft, 1);
  const updated = await source(draft, "d".repeat(40), 2, verified.sequence);
  const next = await select(updated);
  expect(next.selection?.revision).not.toBe(receipt.head);
  expect(await Effect.runPromise(viewer.get(release))).toMatchObject({
    assessment: { status: "unknown" },
    measurement: null,
  });
  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_200 };
  await expect(Effect.runPromise(viewer.record(input))).rejects.toMatchObject({
    reason: "denied",
  });
  await expect(
    Effect.runPromise(writer.record({ ...input, context: goal })),
  ).rejects.toMatchObject({ reason: "invalid" });
  await expect(
    Effect.runPromise(writer.record({ ...input, observedAt: epoch + hour })),
  ).rejects.toMatchObject({ reason: "invalid" });
  await expect(
    Effect.runPromise(
      writer.record({ ...input, generation: release.generation + 1 }),
    ),
  ).rejects.toMatchObject({ reason: "missing" });
  const [record, retry] = await Promise.all([
    Effect.runPromise(writer.record(input)),
    Effect.runPromise(writer.record(input)),
  ]);
  expect(record).toEqual(retry);
  expect(record).toMatchObject({
    recordedBy: "service:bot.access",
    context: {
      ...goal,
      owner: draft.owner,
      pin: {
        scope,
        environmentId: "production",
        ...release,
        version: draft.version,
        proposalDigest: receipt.proposalDigest,
        revision: receipt.head,
      },
    },
  });
  await expect(
    Effect.runPromise(writer.record({ ...input, valueBasisPoints: 5_744 })),
  ).rejects.toMatchObject({ reason: "conflict" });
  const decision = {
    ...input,
    reason: "Keep the release and investigate onboarding completion",
  };
  await expect(
    Effect.runPromise(writer.accept(decision)),
  ).rejects.toMatchObject({ reason: "denied" });
  await expect(
    Effect.runPromise(admin.accept({ ...decision, valueBasisPoints: 5_201 })),
  ).rejects.toMatchObject({ reason: "conflict" });
  expect(outcomeKeys(values)).toHaveLength(1);

  const rollbackReply = await send({
    action: "rollback",
    generation: release.generation,
  });
  expect(rollbackReply.status).toBe(200);
  const restored = Schema.decodeUnknownSync(State)(await rollbackReply.json());
  expect(restored.current).toBe(previous.release.release);
  for (const key of values.keys()) {
    if (key.startsWith("changes/")) values.delete(key);
  }
  expect(
    await Effect.runPromise((await session(publisher)).record(input)),
  ).toEqual(record);
  const accepted = await Effect.runPromise(admin.accept(decision));
  expect(await Effect.runPromise((await session()).accept(decision))).toEqual(
    accepted,
  );
  await expect(
    Effect.runPromise(
      admin.accept({ ...decision, reason: "Override original decision" }),
    ),
  ).rejects.toMatchObject({ reason: "conflict" });
  expect(await Effect.runPromise(viewer.get(release))).toMatchObject({
    assessment: {
      status: "missed",
      percentagePointChange: 2,
      relativePercent: { numerator: 4, denominator: 1 },
      acceptance: { actor: "user:owner", reason: decision.reason },
    },
    measurement: record,
  });
  expect(outcomeKeys(values)).toHaveLength(2);
  const refused = await session(
    reader,
    Effect.fail(new Response(null, { status: 403 })),
  );
  await expect(Effect.runPromise(refused.get(release))).rejects.toMatchObject({
    reason: "denied",
  });
  expect(
    Schema.decodeUnknownSync(Schema.fromJsonString(State))(
      values.get("release"),
    ),
  ).toEqual(restored);

  env.ACCESS_POLICY = JSON.stringify({
    ...scopedPolicy,
    changeScope: { ...scope, projectId: "other" },
  });
  await expect(Effect.runPromise(viewer.get(release))).rejects.toMatchObject({
    reason: "denied",
  });
  const other = await session(reader);
  await expect(Effect.runPromise(other.get(release))).rejects.toMatchObject({
    reason: "missing",
  });
  env.ACCESS_POLICY = JSON.stringify({
    ...scopedPolicy,
    members: scopedPolicy.members.filter(
      (member) => member.principal !== "user:prod",
    ),
  });
  await expect(Effect.runPromise(viewer.get(release))).rejects.toMatchObject({
    reason: "denied",
  });
});

test("only reports a met target for a completed window with recorded data", async () => {
  const future = studio();
  const planned = await future.promote(
    {
      ...draft,
      outcomeGoal: {
        ...goal,
        metric: { ...goal.metric, window: { ...window, end: epoch + hour } },
      },
    },
    0,
  );
  const plannedSession = await future.session();
  expect(
    await Effect.runPromise(plannedSession.get(planned.release)),
  ).toMatchObject({
    assessment: { status: "pending" },
    measurement: null,
  });
  await expect(
    Effect.runPromise(
      plannedSession.record({
        ...planned.release,
        observedAt: window.end,
        valueBasisPoints: 5_750,
      }),
    ),
  ).rejects.toMatchObject({ reason: "invalid" });
  expect(outcomeKeys(future.values)).toHaveLength(0);

  const completed = studio();
  const { release } = await completed.promote(draft, 0);
  const session = await completed.session();
  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_750 };
  await Effect.runPromise(session.record(input));
  expect(await Effect.runPromise(session.get(release))).toMatchObject({
    assessment: { status: "met", percentagePointChange: 7.5 },
  });
  await expect(
    Effect.runPromise(session.accept({ ...input, reason: "Close anyway" })),
  ).rejects.toMatchObject({ reason: "invalid" });
  expect(outcomeKeys(completed.values)).toHaveLength(1);
});

test("validates and round trips the optional adopted outcome goal with the proposal", () => {
  const codec = Schema.fromJsonString(Proposal);
  const proposal = Schema.decodeSync(Proposal)(draft);
  const encoded = Schema.encodeSync(codec)(proposal);
  expect(Schema.decodeSync(codec)(encoded)).toEqual(proposal);
  const { outcomeGoal: _goal, ...legacy } = proposal;
  expect(sha(encoded)).not.toBe(sha(Schema.encodeSync(codec)(legacy)));
  const amendedGoal = Schema.decodeSync(Proposal)({
    ...draft,
    outcomeGoal: { ...goal, targetBasisPoints: 5_800 },
  });
  expect(sha(encoded)).not.toBe(sha(Schema.encodeSync(codec)(amendedGoal)));
  expect(() =>
    Schema.decodeSync(Proposal)({
      ...draft,
      outcomeGoal: { ...goal, targetBasisPoints: 10_001 },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeSync(Proposal)({
      ...draft,
      outcomeGoal: { ...goal, targetBasisPoints: 4_999 },
    }),
  ).toThrow();
  expect(() =>
    Schema.decodeSync(Proposal)({
      ...draft,
      outcomeGoal: {
        ...goal,
        metric: {
          ...goal.metric,
          window: { start: window.end, end: window.start },
        },
      },
    }),
  ).toThrow();
});

test("refuses an observation window that already closed when the release went live", async () => {
  const { promote, session, values } = studio(epoch);
  const { release } = await promote(draft, 0);
  const outcomes = await session();
  await expect(
    Effect.runPromise(
      outcomes.record({
        ...release,
        observedAt: window.end,
        valueBasisPoints: 5_750,
      }),
    ),
  ).rejects.toMatchObject({ reason: "unproven-window" });
  expect(await Effect.runPromise(outcomes.get(release))).toMatchObject({
    assessment: { status: "unknown" },
    measurement: null,
  });
  expect(outcomeKeys(values)).toHaveLength(0);
});

test("requires release timing from the active authority and keeps the coordinator header private", async () => {
  const { env, promote, session, values } = studio();
  const { release } = await promote(draft, 0);
  const pilot = await Effect.runPromise(
    readProjectRelease(env.STORE, undefined),
  );
  if (pilot.servingBy === undefined) throw new Error("Missing pilot timing");
  expect(pilot.servingBy).toBeLessThan(window.start);
  const request = new Request("https://example.com/p/changes", {
    headers: { "Cf-Access-Jwt-Assertion": owner },
  });
  let timing = "invalid";
  const configured = {
    ...env,
    ENVIRONMENT_SCOPE: `${scope.organizationId}/${scope.projectId}/production`,
    ENVIRONMENTS: {
      getByName: () => ({
        fetch: async () =>
          Response.json(pilot.state, {
            headers: { [releaseServingByHeader]: timing },
          }),
      }),
    },
  };
  const connected = await Effect.runPromise(
    environmentBinding(configured, request),
  );
  const outcomes = await session(
    owner,
    readProjectRelease(env.STORE, connected),
  );
  await expect(
    Effect.runPromise(
      outcomes.record({
        ...release,
        observedAt: window.end,
        valueBasisPoints: 5_750,
      }),
    ),
  ).rejects.toMatchObject({ reason: "unproven-window" });
  expect(outcomeKeys(values)).toHaveLength(0);
  timing = String(pilot.servingBy);
  const saved = await Effect.runPromise(
    outcomes.record({
      ...release,
      observedAt: window.end,
      valueBasisPoints: 5_750,
    }),
  );
  expect(saved.servingBy).toBe(pilot.servingBy);
  const body = JSON.stringify({ action: "status" });
  const response = await worker.fetch(
    new Request("https://example.com/_release", {
      method: "POST",
      headers: {
        "Cf-Access-Jwt-Assertion": owner,
        "Content-Length": String(body.length),
        "X-Laranja-Command": "1",
      },
      body,
    }),
    configured,
  );
  expect(response.status).toBe(200);
  expect(response.headers.has(releaseServingByHeader)).toBe(false);
  const missingStamp = studio(null);
  const missingRelease = await missingStamp.promote(draft, 0);
  expect(
    await Effect.runPromise(
      (await missingStamp.session()).get(missingRelease.release),
    ),
  ).toMatchObject({
    assessment: { status: "unknown" },
    measurement: null,
  });
});

test("withdrawal of production access during a record read blocks its delivery and replay", async () => {
  const { env, promote, session } = studio();
  const { release } = await promote(draft, 0);
  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_200 };
  const admin = await session();
  await Effect.runPromise(admin.record(input));
  let withdrawn = false;
  const guarded = await session(
    owner,
    Effect.suspend(() =>
      withdrawn
        ? Effect.fail(new Response(null, { status: 403 }))
        : readProjectRelease(env.STORE, undefined),
    ),
  );
  const original = env.STORE.get.bind(env.STORE);
  env.STORE.get = async (key) => {
    const object = await original(key);
    if (key.startsWith("outcomes/")) withdrawn = true;
    return object;
  };
  await expect(Effect.runPromise(guarded.get(release))).rejects.toMatchObject({
    reason: "denied",
  });
  withdrawn = false;
  await expect(Effect.runPromise(guarded.record(input))).rejects.toMatchObject({
    reason: "denied",
  });
});

test("replays a winning measurement if the concurrent retry sees rollback", async () => {
  const { env, send, promote, session, values } = studio();
  await promote({ ...draft, changeId: "C-23" }, 0);
  const { release } = await promote(draft, 1);
  const input = { ...release, observedAt: window.end, valueBasisPoints: 5_200 };
  const entered = Promise.withResolvers<void>();
  const resume = Promise.withResolvers<void>();
  let reads = 0;
  const paused = await session(
    owner,
    Effect.suspend(() => {
      const read = readProjectRelease(env.STORE, undefined);
      if (++reads !== 2) return read;
      entered.resolve();
      return Effect.promise(() => resume.promise).pipe(Effect.andThen(read));
    }),
  );
  const pending = Effect.runPromise(paused.record(input));
  await Promise.race([entered.promise, pending]);
  const winner = await Effect.runPromise((await session()).record(input));
  expect(
    (await send({ action: "rollback", generation: release.generation })).status,
  ).toBe(200);
  resume.resolve();
  expect(await pending).toEqual(winner);
  expect(outcomeKeys(values)).toHaveLength(1);
});

test("preserves authentication service unavailability", async () => {
  const { env } = studio();
  const request = new Request("https://example.com/p/changes", {
    headers: { "Cf-Access-Jwt-Assertion": owner },
  });
  const initial = await Effect.runPromise(
    authorize(env.ACCESS_POLICY, request),
  );
  const outcomes = outcomeRecords(
    env.STORE,
    initial,
    Effect.fail(new Response(null, { status: 503 })),
    () => readProjectRelease(env.STORE, undefined),
  );
  await expect(Effect.runPromise(outcomes.get({}))).rejects.toMatchObject({
    reason: "unavailable",
  });
});

test("refuses an unrecorded assessment superseded during the storage read", async () => {
  const { env, send, promote, session } = studio();
  await promote({ ...draft, changeId: "C-23" }, 0);
  const { release } = await promote(draft, 1);
  const outcomes = await session();
  const original = env.STORE.get.bind(env.STORE);
  env.STORE.get = async (key) => {
    const item = await original(key);
    if (key.startsWith("outcomes/")) {
      const rolledBack = await send({
        action: "rollback",
        generation: release.generation,
      });
      expect(rolledBack.status).toBe(200);
    }
    return item;
  };
  await expect(Effect.runPromise(outcomes.get(release))).rejects.toMatchObject({
    reason: "conflict",
  });
});

test("uses the final serving time for an unfinished window with no measurement", async () => {
  const { env, promote, session } = studio();
  const { release } = await promote(
    {
      ...draft,
      outcomeGoal: {
        ...goal,
        metric: { ...goal.metric, window: { ...window, end: epoch + hour } },
      },
    },
    0,
  );
  const snapshot = await Effect.runPromise(
    readProjectRelease(env.STORE, undefined),
  );
  let first = true;
  const outcomes = await session(
    owner,
    Effect.sync(() => {
      if (!first) return snapshot;
      first = false;
      return { state: snapshot.state };
    }),
  );
  expect(await Effect.runPromise(outcomes.get(release))).toMatchObject({
    assessment: { status: "pending" },
    measurement: null,
  });
});
