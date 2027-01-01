import { expect, setSystemTime, test } from "bun:test";

import { Schema } from "effect";

import { Principal } from "../src/hosts/access.ts";
import { sha } from "../src/hosts/build.ts";
import { Comparison, ChangeSequence } from "../src/hosts/hosted-change.ts";
import {
  Receipt,
  Report,
  Ticket,
  submissionDigest,
} from "../src/hosts/release.ts";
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
const compareRpc = rpc("compare_change", { changeId });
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

const publishCandidatePreview = async (
  send: ReturnType<typeof fixture>["send"],
  publisher: string,
  fields: Partial<typeof Report.Encoded> = {},
) => {
  const report = Schema.decodeSync(Report)({
    changeId,
    version: proposal.version,
    proposalDigest: initial.proposals[0].proposalDigest,
    head: alternative.revision,
    root: alternative.root,
    ...fields,
  });
  const html = `<p>The welcome page has a link.</p><!-- ${sha(JSON.stringify(report))} -->`;
  const published = await send(
    {
      action: "preview",
      submission: submissionDigest(report),
      html: Buffer.from(html).toString("base64"),
      css: null,
      artifactDigest: sha("index.html " + sha(html) + "\n"),
    },
    publisher,
  );
  expect(published.status).toBe(200);
  const ticket = Schema.decodeUnknownSync(Ticket)(await published.json());
  return { html, ticket, receipt: Receipt.make({ ...report, ...ticket }) };
};

const recorded = async (send: ReturnType<typeof fixture>["send"]) => {
  const publisher = await sign("");
  const { receipt, ticket } = await publishCandidatePreview(send, publisher);
  expect((await send({ action: "record", receipt }, publisher)).status).toBe(
    200,
  );
  return { receipt, ticket, checker: await sign("check") };
};

const viewer = {
  origin: "site-policy",
  environment: "preview",
  canReport: false,
  canApprove: false,
  canSelect: false,
  canVerify: false,
} as const;

const verifyPreview = (
  { sequence, review }: typeof Comparison.Type,
  receipt: typeof Receipt.Type,
) => ({
  action: "verify",
  changeId,
  candidateId: alternative.candidateId,
  expected: sequence,
  review,
  receipt,
});

test("an independent verifier attaches a recorded preview to just the reviewed candidate", async () => {
  const { call, env, send, values, verified } = fixture();
  const publisher = await sign("");
  const checker = await sign("check");
  const reader = await sign("reader");
  const live = await verified("Current production site", 0);
  expect((await send(live.promote)).status).toBe(200);
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);

  const before = await compare(await call(endpoint, sync(0)));
  const { html, ticket, receipt } = await publishCandidatePreview(
    send,
    publisher,
  );
  const command = verifyPreview(before, receipt);
  expect((await call(endpoint, command, checker)).status).toBe(412);
  expect(await compare(await call(endpoint + query))).toEqual(before);
  expect((await send({ action: "record", receipt }, publisher)).status).toBe(
    200,
  );
  const priorObjects = [...values].filter(
    ([key]) => !key.startsWith("changes/"),
  );

  const attached = await compare(await call(endpoint, command, checker));
  expect(attached.sequence).toBe(ChangeSequence.make(before.sequence + 1));
  expect(attached.review).not.toBe(before.review);
  const [verifiedCandidate, sameRevision] = attached.candidates;
  expect(verifiedCandidate.preview).toEqual({
    status: "verified",
    ticket,
    verifier: Principal.make("user:check"),
  });
  expect(sameRevision?.pin.revision).toBe(verifiedCandidate.pin.revision);
  expect(sameRevision?.pin.source).not.toEqual(verifiedCandidate.pin.source);
  expect(sameRevision?.preview).toBeUndefined();
  expect(attached.candidates.map((row) => row.approvalStatus)).toEqual([
    "missing",
    "missing",
  ]);
  expect(attached.selection).toBeNull();
  expect((await call(endpoint, command, checker)).status).toBe(409);

  const link = `/p/${ticket.key}/`;
  const view = await compare(await call(endpoint + query, undefined, reader));
  expect(attached.settings).toEqual({ ...viewer, canVerify: true });
  expect(view).toEqual({ ...attached, settings: viewer });
  expect(await compareTool(await call("/p/mcp", compareRpc, reader))).toEqual(
    view,
  );
  expect(
    await (await call(dashboard + query, undefined, reader)).text(),
  ).toContain(`href="${link}"`);
  const preview = await call(link, undefined, reader);
  expect(preview.status).toBe(200);
  expect(await preview.text()).toContain(html);
  // Strict clients deployed before preview evidence must still receive the
  // original shape, including on the reply to a successful write.
  const legacyView = await compare(
    await call(endpoint + query, undefined, reader, true, false),
  );
  expect(legacyView.candidates[0]).not.toHaveProperty("preview");
  expect(legacyView).not.toHaveProperty("history");
  expect(legacyView).not.toHaveProperty("settings");
  expect(legacyView.review).toBe(view.review);
  const approval = { action: "approve", ...decide(legacyView) };
  const approved = await compare(
    await call(endpoint, approval, owner, true, false),
  );
  expect(approved.candidates[0].approvalStatus).toBe("current");
  expect(approved.candidates[0]).not.toHaveProperty("preview");
  expect(approved).not.toHaveProperty("history");
  expect(approved).not.toHaveProperty("settings");
  expect(
    (await compare(await call(endpoint + query))).candidates[0].preview,
  ).toEqual(verifiedCandidate.preview);

  expect([...values].filter(([key]) => !key.startsWith("changes/"))).toEqual(
    priorObjects,
  );
  const handover = await call("/p/handover");
  expect(handover.status).toBe(200);
  expect(await handover.json()).toMatchObject({
    production: { current: live.artifactDigest, generation: 1 },
  });
});

test("hosted preview verification requires the independent verifier and an exact candidate receipt", async () => {
  const { call, env, send, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify({
    ...hostedPolicy,
    verifiers: ["user:check", "user:prod"],
  });
  const publisher = await sign("");
  const checker = await sign("check");
  const before = await compare(await call(endpoint, sync(0)));
  const { receipt } = await publishCandidatePreview(send, publisher);
  expect((await send({ action: "record", receipt }, publisher)).status).toBe(
    200,
  );
  const correct = verifyPreview(before, receipt);
  expect(
    (
      await call(
        endpoint,
        { ...correct, review: sha("different review") },
        checker,
      )
    ).status,
  ).toBe(409);
  for (const token of [
    owner,
    publisher,
    await sign("reader"),
    await sign("prod"),
  ]) {
    expect((await call(endpoint, correct, token)).status).toBe(403);
  }
  expect((await call(endpoint, correct, checker, false)).status).toBe(403);
  expect(
    (await call(endpoint, { ...correct, verifier: "user:check" }, checker))
      .status,
  ).toBe(400);
  for (const fields of [
    { changeId: "another-change" },
    { version: 2 },
    { proposalDigest: sha("different proposal") },
    { head: "c".repeat(40) },
    { root: "another-site" },
  ]) {
    const mismatch = await publishCandidatePreview(send, publisher, fields);
    expect(
      (await send({ action: "record", receipt: mismatch.receipt }, publisher))
        .status,
    ).toBe(200);
    const rejected = await call(
      endpoint,
      verifyPreview(before, mismatch.receipt),
      checker,
    );
    expect(rejected.status).toBe(412);
  }
  expect(await compare(await call(endpoint + query))).toEqual(before);
  expect(
    [...values.keys()].filter((key) => key.startsWith("verified/")),
  ).toEqual([]);
});

test("a verifier cannot attach a preview to unavailable or unchanged source", async () => {
  const { call, env, send } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const { receipt, checker } = await recorded(send);
  for (const [expected, candidate] of [
    { ...alternative, available: false },
    { ...alternative, revision: alternative.base, generation: 1 },
  ].entries()) {
    const report = sync(expected, { ...initial, candidates: [candidate] });
    const view = await compare(await call(endpoint, report));
    const verify = verifyPreview(view, receipt);
    expect((await call(endpoint, verify, checker)).status).toBe(409);
    expect(await compare(await call(endpoint + query))).toEqual(view);
  }
});

test("preview failure reasons agree across clients without exposing a ticket or changing decisions", async () => {
  const { call, env, send, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const { ticket, receipt, checker } = await recorded(send);
  const start = await compare(await call(endpoint, sync(0)));
  const command = verifyPreview(start, receipt);
  const verified = await compare(
    await call(endpoint, command, checker, true, true, false),
  );
  expect(verified).not.toHaveProperty("history");
  expect(verified).not.toHaveProperty("settings");
  expect(verified.candidates[0].preview).toMatchObject({
    status: "verified",
    ticket,
  });
  const approved = await compare(
    await call(endpoint, { action: "approve", ...decide(verified) }),
  );
  expect(approved.history).toMatchObject([{ action: "approve", sequence: 3 }]);
  for (const [key, reason] of [
    ["previews/" + ticket.key, "preview-missing"],
    ["receipts", "receipt-mismatch"],
    ["assets/" + receipt.artifactDigest, "check-unavailable"],
  ] as const) {
    const saved = values.get(key);
    if (!saved) throw new Error("Missing test fixture " + key);
    values.delete(key);
    const failed = await compare(await call(endpoint + query));
    expect(failed.candidates[0].preview).toEqual({
      status: "unavailable",
      reason,
    });
    expect(failed.history).toEqual(approved.history);
    expect(failed.review).toBe(approved.review);
    expect(failed.candidates[0].approvalStatus).toEqual("current");
    expect(await compareTool(await call("/p/mcp", compareRpc))).toEqual(failed);
    const prior = await compare(
      await call(endpoint + query, undefined, owner, true, true, false),
    );
    expect(prior).not.toHaveProperty("history");
    expect(prior).not.toHaveProperty("settings");
    expect(prior.candidates[0].preview).toEqual({ status: "unavailable" });
    values.set(key, saved);
  }
  expect(await compare(await call(endpoint + query))).toEqual(approved);
});

test("a verified preview is withheld after revocation and stays stale when a candidate returns to its old SHA", async () => {
  const { call, env, send } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const { ticket, receipt, checker } = await recorded(send);
  const before = await compare(await call(endpoint, sync(0)));
  const attached = await compare(
    await call(endpoint, verifyPreview(before, receipt), checker),
  );
  const link = `/p/${ticket.key}/`;

  env.ACCESS_POLICY = JSON.stringify({ ...hostedPolicy, verifiers: [] });
  const revoked = await compare(await call(endpoint + query));
  expect(revoked.candidates[0].preview).toEqual({
    status: "unavailable",
    reason: "verifier-revoked",
  });
  expect(await (await call(dashboard + query)).text()).not.toContain(link);

  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  const moved = await compare(
    await call(
      endpoint,
      sync(attached.sequence, {
        ...initial,
        candidates: [
          { ...alternative, revision: "c".repeat(40), generation: 1 },
          other,
        ],
      }),
    ),
  );
  expect(moved.candidates[0].preview).toEqual({ status: "stale" });
  const returned = await compare(
    await call(
      endpoint,
      sync(moved.sequence, {
        ...initial,
        candidates: [{ ...alternative, generation: 2 }, other],
      }),
    ),
  );
  expect(returned.candidates[0].pin.revision).toBe(receipt.head);
  expect(returned.candidates[0].preview).toEqual({ status: "stale" });
  expect(returned.candidates[1]?.preview).toBeUndefined();
  expect(await (await call(dashboard + query)).text()).not.toContain(link);
});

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
    history: [],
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
  const handed = await compareTool(await call("/p/mcp", compareRpc, agent));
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
  const reviewedPin = {
    candidateId: alternative.candidateId,
    reportedBy: "user:owner",
    revision: alternative.revision,
    generation: 0,
  };
  expect(Schema.encodeSync(Comparison)(after).history).toEqual([
    {
      ...reviewedPin,
      sequence: 2,
      by: "user:owner",
      action: "approve",
      reason: approval.reason,
    },
    {
      ...reviewedPin,
      sequence: 3,
      by: "service:bot.access",
      action: "select",
      reason: selection.reason,
    },
  ]);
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
    history: [
      { sequence: 2, action: "approve", generation: 0 },
      { sequence: 3, action: "select", generation: 0 },
      { sequence: 7, action: "approve", generation: 3 },
    ],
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

test("a journal copied to another Change fails closed", async () => {
  const { call, env, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
  expect((await call(endpoint, sync(0))).status).toBe(200);
  const [key, journal] =
    [...values].find(([name]) => name.startsWith("changes/")) ?? [];
  if (!key || !journal) throw new Error("Missing Change journal");
  values.set(key.replace(/welcome$/, "other"), journal);
  expect((await call(endpoint + "?changeId=other")).status).toBe(503);
  expect((await call(endpoint + query)).status).toBe(200);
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
  expect(start.settings).toEqual({
    ...viewer,
    canApprove: true,
    canReport: true,
    canSelect: true,
  });
  const inspect = async () =>
    compare(await call(endpoint + query, undefined, agent));
  expect((await inspect()).settings).toEqual({ ...viewer, canSelect: true });
  for (const restricted of [
    { runner: "service:bot.access" },
    { verifiers: ["service:bot.access"] },
  ]) {
    env.ACCESS_POLICY = JSON.stringify({ ...hostedPolicy, ...restricted });
    const restrictedView = await inspect();
    expect(restrictedView.review).toBe(approved.review);
    expect(restrictedView.sequence).toBe(approved.sequence);
    expect(restrictedView.settings).toEqual({
      ...viewer,
      canVerify: "verifiers" in restricted,
    });
    expect(
      (await call(endpoint, { action: "select", ...decide(approved) }, agent))
        .status,
    ).toBe(403);
  }
  env.ACCESS_POLICY = JSON.stringify({
    ...hostedPolicy,
    verifiers: ["user:owner"],
  });
  const now = await inspect();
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
  expect((await call("/p/mcp", compareRpc, prod)).status).toBe(403);
});

test.serial(
  "a preview that expires during the conditional write is unavailable in the verification response",
  async () => {
    const { call, env, send } = fixture();
    env.ACCESS_POLICY = JSON.stringify(hostedPolicy);
    const { ticket, receipt, checker } = await recorded(send);
    const before = await compare(await call(endpoint, sync(0)));
    const entered = Promise.withResolvers<string>();
    const resume = Promise.withResolvers<void>();
    const put = env.STORE.put.bind(env.STORE);
    env.STORE.put = async (...args) => {
      entered.resolve(args[0]);
      await resume.promise;
      return put(...args);
    };

    try {
      const pending = call(endpoint, verifyPreview(before, receipt), checker);
      const key = await Promise.race([
        entered.promise,
        pending.then(({ status }) => {
          throw new Error(`Verification returned ${status} before writing`);
        }),
      ]);
      expect(key).toStartWith("changes/");
      setSystemTime(ticket.expires);
      resume.resolve();

      const attached = await compare(await pending);
      expect(attached.sequence).toBe(ChangeSequence.make(before.sequence + 1));
      expect(attached.candidates[0].preview).toEqual({
        status: "unavailable",
        reason: "preview-expired",
      });
      const reader = await sign("reader");
      expect(
        await compare(await call(endpoint + query, undefined, reader)),
      ).toEqual({ ...attached, settings: viewer });
    } finally {
      resume.resolve();
      setSystemTime();
    }
  },
);
