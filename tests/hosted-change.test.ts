import { expect, test } from "bun:test";

import { Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { Comparison, ChangeSequence } from "../src/hosts/hosted-change.ts";
import {
  Change,
  Proposal,
  currentCandidatePin,
} from "../src/preview-plan/index.ts";
import { fixture, owner, policy, sign, worker } from "./site-fixture.ts";

const origin = "https://example.com";
const endpoint = "/p/change";
const dashboard = "/p/changes";
const changeId = "welcome";
const query = "?changeId=" + changeId;
const changeScope = { organizationId: "studio", projectId: "welcome" };
const proposal: typeof Proposal.Encoded = {
  changeId,
  version: 1,
  owner: "owner",
  intent: "Improve the welcome page",
  outcome: "Visitors can find the link",
  constraints: ["Preserve the visible link"],
  examples: ["Open the welcome page"],
  evidence: ["Check for the link"],
};
const alternative = {
  candidateId: "inline",
  contributor: "maker",
  specification: "Put the link beside the welcome text",
  root: "site",
  base: "b".repeat(40),
  revision: "a".repeat(40),
  available: true,
  generation: 0,
  source: {
    scope: changeScope,
    provider: "artifacts",
    connectionId: "cloud",
    repositoryId: "welcome-inline",
    ref: "HEAD",
  },
} satisfies (typeof Change.Encoded.candidates)[number];
const other = {
  ...alternative,
  candidateId: "footer",
  specification: "Show the link below the welcome text",
  source: { ...alternative.source, repositoryId: "welcome-footer" },
};
const initial = {
  scope: changeScope,
  changeId,
  proposals: [{ proposal, proposalDigest: sha(JSON.stringify(proposal)) }],
  legacyImports: [],
  candidates: [alternative, other],
  evidence: [],
  selections: [],
} satisfies typeof Change.Encoded;
const pinFor = (id: string, snapshot: typeof Change.Encoded = initial) => {
  const change = Schema.decodeSync(Change)(snapshot);
  const candidate = change.candidates.find((row) => row.candidateId === id);
  if (!candidate) throw new Error("Missing candidate in test snapshot");
  return currentCandidatePin(change, candidate.candidateId);
};
const hostedPolicy = { ...policy, changeScope };
const sync = (expected: number, change: typeof Change.Encoded = initial) => ({
  action: "sync",
  expected,
  change,
});
const rpc = (name: string, args: unknown) => ({
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name, arguments: args },
});
const decide = (
  { sequence, review }: typeof Comparison.Type,
  candidateId = alternative.candidateId,
) => ({
  changeId,
  candidateId,
  expected: sequence,
  review,
  reason: "Visitors found the link",
});
const decode = Schema.decodeUnknownSync(Comparison, {
  onExcessProperty: "error",
});
const compare = async (result: Response) => {
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  return decode(await result.json());
};
const toolReply = Schema.decodeUnknownSync(
  Schema.Struct({
    result: Schema.Struct({ structuredContent: Schema.Unknown }),
  }),
);
const compareTool = async (result: Response) => {
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  return decode(toolReply(await result.json()).result.structuredContent);
};
const form = (args: ReturnType<typeof decide>) => {
  const body = new URLSearchParams({
    ...args,
    action: "approve",
    expected: String(args.expected),
  });
  return new Request(origin + dashboard, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-www-form-urlencoded",
      "Content-Length": String(body.toString().length),
      "Cf-Access-Jwt-Assertion": owner,
      Origin: origin,
      "Sec-Fetch-Site": "same-origin",
    },
    body,
  });
};

test("a human compares and approves a Change in the dashboard and an agent selects it through MCP", async () => {
  const { call, env, send, values, verified } = fixture();
  const live = await verified("current production site", 0);
  expect((await send(live.promote)).status).toBe(200);
  const release = [...values];
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const agent = await sign("");

  expect((await call(endpoint, sync(0), agent)).status).toBe(403);
  expect((await call(endpoint, sync(0))).status).toBe(200);
  const before = await compare(await call(endpoint + query));
  expect(before).toMatchObject({
    scope: changeScope,
    proposal,
    proposalDigest: initial.proposals[0].proposalDigest,
    sequence: 1,
    reportedBy: "user:owner",
    candidates: [
      {
        pin: pinFor("inline"),
        available: true,
        approval: null,
        approvalStatus: "missing",
        nextActions: ["approve"],
      },
      {
        pin: pinFor("footer"),
        available: true,
        approval: null,
        approvalStatus: "missing",
        nextActions: ["approve"],
      },
    ],
    selection: null,
  });
  const page = await call(dashboard + query);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain(alternative.specification);
  expect(html).toContain(other.specification);
  expect(html).toContain(before.review);
  const approval = decide(before);
  expect(
    (await call(endpoint, { action: "approve", ...approval }, agent)).status,
  ).toBe(403);
  const approved = await worker.fetch(form(approval), env);
  expect(approved.status).toBe(303);
  expect(approved.headers.get("Location")).toBe(dashboard + query);
  const staleForm = await worker.fetch(form(approval), env);
  expect(staleForm.status).toBe(409);
  expect(await staleForm.text()).toContain(`href="${dashboard + query}"`);

  const agentView = await compare(
    await call(endpoint + query, undefined, agent),
  );
  expect(agentView).toMatchObject({
    sequence: 2,
    candidates: [
      {
        pin: pinFor("inline"),
        approval: {
          by: "user:owner",
          reason: approval.reason,
          revision: alternative.revision,
          generation: 0,
        },
        approvalStatus: "current",
        nextActions: ["select"],
      },
      { pin: pinFor("footer"), approvalStatus: "missing", nextActions: [] },
    ],
  });
  const handed = await compareTool(
    await call("/p/mcp", rpc("compare_change", { changeId }), agent),
  );
  expect(handed).toEqual(agentView);
  const ownerView = await compare(await call(endpoint + query));
  const self = await call(endpoint, { action: "select", ...decide(ownerView) });
  expect(self.status).toBe(403);

  const selection = {
    ...decide(handed),
    reason: "Prefer the inline link to the footer",
  };
  const selected = await call(
    "/p/mcp",
    rpc("select_candidate", selection),
    agent,
  );
  const after = await compare(await call(endpoint + query, undefined, agent));
  expect(await compareTool(selected)).toEqual(after);
  expect(after).toMatchObject({
    sequence: 3,
    selection: {
      candidateId: "inline",
      by: "service:bot.access",
      reason: selection.reason,
      revision: alternative.revision,
      generation: 0,
      current: true,
    },
  });
  expect([...values].filter(([key]) => !key.startsWith("changes/"))).toEqual(
    release,
  );
  const handover = await call("/p/handover");
  expect(handover.status).toBe(200);
  expect(await handover.json()).toMatchObject({
    production: { current: live.artifactDigest, generation: 1 },
  });
});

test("source movement and live permission changes fence older approval and selection", async () => {
  const { call, env } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const agent = await sign("");
  expect((await call(endpoint, sync(0))).status).toBe(200);
  const view = await compare(await call(endpoint + query));
  expect(
    (await call(endpoint, { action: "approve", ...decide(view) })).status,
  ).toBe(200);
  const approved = await compare(
    await call(endpoint + query, undefined, agent),
  );
  const selection = { action: "select", ...decide(approved) };
  expect((await call(endpoint, selection, agent)).status).toBe(200);

  const observation = (
    generation: number,
    revision = alternative.revision,
    available = true,
  ) => ({
    ...initial,
    candidates: [{ ...alternative, available, generation, revision }, other],
  });
  const newHead = "c".repeat(40);
  expect((await call(endpoint, sync(3, observation(0, newHead)))).status).toBe(
    409,
  );
  const moved = observation(1, newHead);
  expect((await call(endpoint, sync(3, moved))).status).toBe(200);
  const changed = await compare(await call(endpoint + query, undefined, agent));
  expect(changed.candidates[0]).toMatchObject({
    pin: pinFor("inline", moved),
    approvalStatus: "stale",
    nextActions: [],
  });
  expect(changed.selection?.current).toBe(false);

  const absent = observation(2, newHead, false);
  expect((await call(endpoint, sync(4, absent))).status).toBe(200);
  const offline = await compare(await call(endpoint + query, undefined, agent));
  expect(offline.candidates[0]).toMatchObject({
    available: false,
    blockers: ["source-unavailable"],
    nextActions: [],
  });

  expect((await call(endpoint, sync(5, initial))).status).toBe(409);
  expect((await call(endpoint, sync(5, observation(2)))).status).toBe(409);
  const returned = observation(3);
  expect((await call(endpoint, sync(5, returned))).status).toBe(200);
  const stale = await compare(await call(endpoint + query, undefined, agent));
  expect(stale).toMatchObject({
    sequence: 6,
    candidates: [
      {
        pin: pinFor("inline", returned),
        available: true,
        approvalStatus: "stale",
        nextActions: [],
      },
      { pin: pinFor("footer"), approvalStatus: "missing" },
    ],
    selection: {
      candidateId: "inline",
      revision: alternative.revision,
      generation: 0,
      current: false,
    },
  });
  expect((await call(endpoint, selection, agent)).status).toBe(409);
  const review = await compare(await call(endpoint + query));
  expect(
    (await call(endpoint, { action: "approve", ...decide(review) })).status,
  ).toBe(200);
  const reapproved = await compare(
    await call(endpoint + query, undefined, agent),
  );
  expect(reapproved).toMatchObject({
    sequence: 7,
    selection: { candidateId: "inline", generation: 0, current: false },
    candidates: [
      { approvalStatus: "current", nextActions: ["select"] },
      { approvalStatus: "missing" },
    ],
  });

  const staleReview = { ...selection, expected: reapproved.sequence };
  expect((await call(endpoint, staleReview, agent)).status).toBe(409);

  env.ACCESS_POLICY = JSON.stringify({
    ...hostedPolicy,
    grants: policy.grants.map((grant) =>
      grant.team === "ops" ? { ...grant, preview: "Viewer" } : grant,
    ),
  });
  const revoked = await compare(await call(endpoint + query, undefined, agent));
  expect(revoked).toMatchObject({
    sequence: 7,
    candidates: [
      { approvalStatus: "revoked", nextActions: [] },
      { approvalStatus: "missing", nextActions: [] },
    ],
  });
  const revokedSelection = await call(
    endpoint,
    { action: "select", ...decide(revoked) },
    agent,
  );
  expect(revokedSelection.status).toBe(409);
  expect(await compare(await call(endpoint + query, undefined, agent))).toEqual(
    revoked,
  );
});

test("the hosted Change gate refuses malformed, unauthorised and competing commands", async () => {
  const { call, env, values } = fixture();
  const disabled = await call(endpoint, sync(0));
  expect(disabled.status).toBe(404);
  expect(values.size).toBe(0);
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const reader = await sign("reader");
  const intruder = await sign("outsider");
  expect((await call(endpoint, sync(0), owner, false)).status).toBe(403);
  expect((await call(endpoint, sync(0), reader)).status).toBe(403);
  expect((await call(endpoint, sync(0), intruder)).status).toBe(403);
  expect(
    (await call(endpoint, { ...sync(0), principal: "user:owner" })).status,
  ).toBe(400);
  const anotherScope = { ...changeScope, projectId: "other-workspace" };
  const foreign = {
    ...initial,
    scope: anotherScope,
    candidates: initial.candidates.map((candidate) => ({
      ...candidate,
      source: { ...candidate.source, scope: anotherScope },
    })),
  };
  expect((await call(endpoint, sync(0, foreign))).status).toBe(403);
  expect(
    (
      await call(
        endpoint,
        sync(0, { ...initial, candidates: [{ ...alternative, source: null }] }),
      )
    ).status,
  ).toBe(400);
  expect(values.size).toBe(0);

  expect((await call(endpoint, sync(0))).status).toBe(200);
  expect((await call(endpoint + query, undefined, "")).status).toBe(403);
  expect((await call(endpoint + query, undefined, intruder)).status).toBe(403);
  expect(
    await compare(await call(endpoint + query, undefined, reader)),
  ).toMatchObject({
    candidates: [{ nextActions: [] }, { nextActions: [] }],
  });
  const view = await compare(await call(endpoint + query));
  // Let both requests reach R2 with the same ETag before either can write.
  const conditional = env.STORE.put.bind(env.STORE);
  const contenders = Promise.withResolvers<void>();
  let attempted = 0;
  env.STORE.put = async (...args) => {
    attempted++;
    if (attempted === 2) contenders.resolve();
    await contenders.promise;
    return conditional(...args);
  };
  const attempts = await Promise.all([
    call(endpoint, { action: "approve", ...decide(view, "inline") }),
    call(endpoint, { action: "approve", ...decide(view, "footer") }),
  ]);
  expect(attempted).toBe(2);
  expect(attempts.map(({ status }) => status).sort((a, b) => a - b)).toEqual([
    200, 409,
  ]);
  const after = await compare(await call(endpoint + query));
  expect(after).toMatchObject({ sequence: 2, selection: null });
  const statuses = attempts.map(({ status }) =>
    status === 200 ? "current" : "missing",
  );
  expect(after).toMatchObject({
    candidates: statuses.map((approvalStatus) => ({ approvalStatus })),
  });
});

test("one candidate needs no alternative and a lost response is safe to reconcile", async () => {
  const { env, call, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const change = { ...initial, candidates: [alternative] };
  const { review, sequence } = await compare(
    await call(endpoint, sync(0, change)),
  );
  const before = await compare(await call(endpoint, sync(sequence, change)));
  expect(before.review).toBe(review);
  expect(before.candidates).toHaveLength(1);
  const approve = { action: "approve", ...decide(before) };
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (...args) => {
    await put(...args);
    throw new Error("Unconfirmed write");
  };
  expect((await call(endpoint, approve)).status).toBe(503);
  env.STORE.put = put;
  expect((await call(endpoint, approve)).status).toBe(409);
  const after = await compare(
    await call(endpoint + query, undefined, await sign("")),
  );
  expect(after.sequence).toBe(ChangeSequence.make(2));
  expect(after.candidates[0].nextActions).toEqual(["select"]);
  expect(
    (
      await call(
        endpoint,
        sync(2, {
          ...change,
          candidates: [
            {
              ...alternative,
              specification: "Redefine success",
              generation: 1,
            },
          ],
        }),
      )
    ).status,
  ).toBe(409);
  expect(
    (
      await call(
        endpoint,
        sync(2, {
          ...change,
          candidates: [{ ...alternative, source: other.source, generation: 1 }],
        }),
      )
    ).status,
  ).toBe(409);
  expect(values.size).toBe(1);
});

test("hosted review supports connected adapters only and each approval authorises one choice", async () => {
  const { env, call } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const local = {
    ...alternative,
    source: { ...alternative.source, provider: "local-git" as const },
  };
  expect(
    (await call(endpoint, sync(0, { ...initial, candidates: [local] }))).status,
  ).toBe(400);
  const agent = await sign("");
  const inspect = async (token = agent) =>
    compare(await call(endpoint + query, undefined, token));
  const write = async (action: string, candidateId: string, token: string) =>
    call(
      endpoint,
      { action, ...decide(await inspect(token), candidateId) },
      token,
    );
  await compare(await call(endpoint, sync(0)));
  for (const id of ["inline", "footer"])
    await compare(await write("approve", id, owner));
  for (const id of ["inline", "footer"])
    await compare(await write("select", id, agent));
  expect((await write("select", "inline", agent)).status).toBe(409);
  const pending = await inspect(owner);
  expect(pending.candidates[0].approvalStatus).toEqual("stale");
  expect(pending.candidates[0].nextActions).toEqual(["approve"]);
  await compare(await write("approve", "inline", owner));
  const current = await compare(await write("select", "inline", agent));
  expect(current.selection).toMatchObject({
    candidateId: "inline",
    current: true,
  });
});

test("the decision limit reserves room to invalidate the last approved revision", async () => {
  const { env, call, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const start = await compare(await call(endpoint, sync(0)));
  await compare(await call(endpoint, { action: "approve", ...decide(start) }));
  const stored = Array.from(values.entries())[0];
  if (!stored) throw new Error("Missing Change");
  const [key, body] = stored;
  const journal = Schema.decodeSync(
    Schema.fromJsonString(
      Schema.Struct({
        snapshot: Schema.Unknown,
        reportedBy: Schema.String,
        sequence: Schema.Number,
        decisions: Schema.NonEmptyArray(
          Schema.Record(Schema.String, Schema.Unknown),
        ),
      }),
    ),
  )(body);
  const approval = journal.decisions[0];
  const items = [];
  let size = body.length;
  for (let sequence = 1; size < 508 * 1024 - 800; sequence++) {
    const item = { ...approval, sequence, reason: "a".repeat(900) };
    size += JSON.stringify(item).length + 1;
    items.push(item);
  }
  const sequence = items.length + 1;
  values.set(
    key,
    JSON.stringify({
      ...journal,
      sequence,
      decisions: [...items, { ...approval, sequence }],
    }),
  );
  const agent = await sign("");
  const approved = await compare(
    await call(endpoint + query, undefined, agent),
  );
  expect(
    (
      await call(
        endpoint,
        { action: "select", ...decide(approved), reason: "x".repeat(1024) },
        agent,
      )
    ).status,
  ).toBe(413);
  const moved = await compare(
    await call(
      endpoint,
      sync(sequence, {
        ...initial,
        candidates: [
          { ...alternative, revision: "c".repeat(64), generation: 1 },
          other,
        ],
      }),
    ),
  );
  expect(moved.candidates[0].approvalStatus).toEqual("stale");
});

test("dedicated verifier and runner identities cannot make Change decisions", async () => {
  const { env, call } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const start = await compare(await call(endpoint, sync(0)));
  const approved = await compare(
    await call(endpoint, { action: "approve", ...decide(start) }),
  );
  const agent = await sign("");
  for (const restricted of [
    { runner: "service:bot.access" },
    { verifiers: ["service:bot.access"] },
  ]) {
    env.ACCESS_POLICY = JSON.stringify({ ...hostedPolicy, ...restricted });
    expect(
      (await call(endpoint, { action: "select", ...decide(approved) }, agent))
        .status,
    ).toBe(403);
  }
  env.ACCESS_POLICY = JSON.stringify({
    ...hostedPolicy,
    verifiers: ["user:owner"],
  });
  const now = await compare(await call(endpoint + query, undefined, agent));
  expect(now.candidates[0].approvalStatus).toEqual("revoked");
  expect((await call(endpoint, sync(2))).status).toBe(403);
  env.ACCESS_POLICY = JSON.stringify({
    ...hostedPolicy,
    members: policy.members.filter(
      (m) => m.principal !== "user:prod" || m.team === "prod",
    ),
  });
  const prod = await sign("prod");
  for (const path of [endpoint + query, dashboard + query, "/p/"])
    expect((await call(path, undefined, prod)).status).toBe(403);
  expect(
    (await call("/p/mcp", rpc("compare_change", { changeId }), prod)).status,
  ).toBe(403);
});
