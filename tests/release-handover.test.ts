import { expect, test } from "bun:test";

import { Schema } from "effect";

import { Handover } from "../src/hosts/handover.ts";
import { Command, Registered } from "../src/hosts/release.ts";
import { fixture, owner, policy, sign, worker } from "./site-fixture.ts";

const path = "/p/handover";
const callTool = {
  jsonrpc: "2.0",
  id: 1,
  method: "tools/call",
  params: { name: "release_handover", arguments: {} },
};
const encode = Schema.encodeSync(Handover);
const decode = Schema.decodeUnknownSync(Handover, {
  onExcessProperty: "error",
});

const readHandover = async (result: Response) => {
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  return encode(decode(await result.json()));
};

test("handover requires preview read and production status before accessing the store", async () => {
  const { call, env, values } = fixture();
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: policy.members.filter(
      (member) =>
        !(member.principal === "user:prod" && member.team === "review"),
    ),
  });
  env.STORE.get = async () => {
    throw new Error("An unauthorised handover must not read the store");
  };
  for (const token of ["", await sign("reader"), await sign("prod")]) {
    const response = await call(path, undefined, token);
    expect(response.status).toBe(403);
    expect(await response.text()).toBe("");
  }
  const mcpDenied = await call("/p/mcp", callTool, await sign("reader"));
  expect(await mcpDenied.json()).toMatchObject({ error: { code: -32003 } });
  const response = await worker.fetch(
    new Request("https://example.com" + path, {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": owner },
    }),
    env,
  );
  expect(response.status).toBe(405);
  expect(response.headers.get("Allow")).toBe("GET");
  expect(values.size).toBe(0);
});

test("handover reports scope, exact evidence, and unknown observations without a write", async () => {
  const { call, env, values, send, verified } = fixture();
  expect(await readHandover(await call(path))).toEqual({
    previews: [],
    production: {
      generation: 0,
      current: null,
      previous: null,
      rollbackEligible: false,
    },
    observation: "unknown",
  });
  const previous = await verified("previous", 0);
  expect((await send(previous.promote)).status).toBe(200);
  const live = await verified("live", 1);
  expect((await send(live.promote)).status).toBe(200);
  const candidate = await verified("next", 2);
  const removed = await verified("removed", 2);
  values.delete("previews/" + removed.key);
  const stored = [...values];
  let writes = 0;
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = (...args) => {
    writes++;
    return put(...args);
  };
  const result = await readHandover(await call(path));
  expect(result.production).toEqual({
    generation: 2,
    current: live.artifactDigest,
    previous: previous.artifactDigest,
    currentEvidence: live.promote.evidence,
    previousEvidence: previous.promote.evidence,
    rollbackEligible: true,
  });
  expect(result.observation).toBe("unknown");
  expect(result.previews).toEqual([
    {
      ...candidate.register.receipt,
      url: "https://example.com/p/" + candidate.key + "/",
      evidence: {
        id: candidate.promote.evidence,
        candidateHead: candidate.promote.candidateHead,
      },
      outcome: "unknown",
      blockers: [],
      nextActions: ["review-outcome", "promote"],
      promotion: { ...candidate.promote, action: "promote" },
    },
    {
      ...live.register.receipt,
      url: "https://example.com/p/" + live.key + "/",
      evidence: null,
      outcome: "unknown",
      blockers: ["already-current"],
      nextActions: ["review-outcome"],
    },
    {
      ...previous.register.receipt,
      url: "https://example.com/p/" + previous.key + "/",
      evidence: null,
      outcome: "unknown",
      blockers: ["evidence-missing"],
      nextActions: ["review-outcome"],
    },
  ]);
  expect(candidate.register.receipt.head).not.toBe(
    candidate.promote.candidateHead,
  );
  const viewer = await readHandover(
    await call(path, undefined, await sign("")),
  );
  expect(viewer.production.rollbackEligible).toBe(false);
  expect(viewer.previews.find((row) => row.key === candidate.key)).toEqual({
    ...candidate.register.receipt,
    url: "https://example.com/p/" + candidate.key + "/",
    evidence: {
      id: candidate.promote.evidence,
      candidateHead: candidate.promote.candidateHead,
    },
    outcome: "unknown",
    blockers: ["promotion-not-permitted"],
    nextActions: ["review-outcome"],
  });
  const dashboard = await (await call("/p/")).text();
  const commands = [
    ...dashboard.matchAll(/name="command" value="([^"]+)"/g),
  ].map(([, value]) =>
    Schema.decodeSync(Schema.fromJsonString(Command))(
      (value ?? "").replaceAll("&quot;", '"'),
    ),
  );
  expect(commands.map((cmd) => Schema.encodeSync(Command)(cmd))).toEqual([
    { action: "rollback", generation: result.production.generation },
    ...result.previews.flatMap((entry) =>
      entry.promotion ? [entry.promotion] : [],
    ),
    { action: "rollback", generation: 2, to: 1 },
  ]);
  expect(dashboard).toContain("Awaiting evidence");
  expect(dashboard).toContain("In production");
  expect(dashboard).toContain(candidate.register.receipt.head);
  const mcp = await call("/p/mcp", callTool);
  expect(await mcp.json()).toEqual({
    jsonrpc: "2.0",
    id: callTool.id,
    result: {
      structuredContent: result,
      content: [{ type: "text", text: JSON.stringify(result) }],
    },
  });
  expect(writes).toBe(0);
  expect([...values]).toEqual(stored);
  expect(encode(decode(result))).toEqual(result);
  expect(() => decode({ ...result, observation: "healthy" })).toThrow();
  expect(() =>
    decode({
      ...result,
      previews: result.previews.map((row) => ({ ...row, outcome: "achieved" })),
    }),
  ).toThrow();
});

test("the dashboard shows checked evidence without release controls to a production viewer", async () => {
  const { call, send, verified } = fixture();
  const live = await verified("live", 0);
  expect((await send(live.promote)).status).toBe(200);
  const candidate = await verified("candidate", 1);
  const viewer = await sign("");
  const page = await call("/p/", undefined, viewer);
  expect(page.status).toBe(200);
  expect(page.headers.get("Cache-Control")).toBe("no-store");
  const html = await page.text();
  expect(html).not.toMatch(/<script\b/i);
  expect(html).not.toContain('id="state"');
  expect(html).toContain(candidate.register.receipt.head);
  expect(html).toContain(candidate.promote.evidence);
  expect(html).toContain(candidate.promote.candidateHead);
  expect(html).toContain('class="verified">Verified · operator required');
  expect(html).toContain("Review outcome");
  expect(html).not.toContain("Register evidence");
  expect(html).not.toContain('name="command"');
  expect(html).not.toContain("Confirm promotion");
  const text = html.replaceAll(/<[^>]+>/g, " ").replaceAll(/\s+/g, " ");
  expect(text).toContain("Health unknown");
  expect(text).toContain("Outcome unknown");
});

test("preview-only readers can open a preview without seeing its production handover", async () => {
  const { call, send, values, verified } = fixture();
  const live = await verified("live", 0);
  expect((await send(live.promote)).status).toBe(200);
  values.delete("previews/" + live.key);
  const candidate = await verified("candidate", 1);
  const reader = await sign("reader");
  const page = await call("/p/", undefined, reader);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).not.toContain("Generation 1");
  expect(html).not.toContain("Health unknown");
  expect(html).not.toContain('class="production list"');
  expect(html).not.toContain(live.artifactDigest.slice(0, 16));
  expect(html).not.toContain(live.promote.evidence);
  expect(html).not.toContain(candidate.promote.evidence);
  expect(html).not.toContain(candidate.promote.candidateHead);
  expect(html).not.toContain("Review outcome");
  expect(html).not.toContain('name="command"');
  const preview = "/p/" + candidate.key + "/";
  expect(html).toContain(`href="${preview}"`);
  const opened = await call(preview, undefined, reader);
  expect(opened.status).toBe(200);
  expect(await opened.text()).toBe("candidate");
});

test("handover suppresses promotion for unavailable and no longer independent evidence", async () => {
  const { call, env, values, verified } = fixture();
  const revoked = await verified("revoked", 0);
  const unavailable = await verified("unavailable", 0);
  values.delete("verified/" + unavailable.promote.evidence);
  env.ACCESS_POLICY = JSON.stringify({ ...policy, verifiers: [] });
  const result = await readHandover(await call(path));
  expect(result.previews.find((row) => row.key === revoked.key)).toMatchObject({
    blockers: ["verifier-not-independent"],
    evidence: {
      id: revoked.promote.evidence,
      candidateHead: revoked.promote.candidateHead,
    },
    nextActions: ["review-outcome"],
  });
  expect(
    result.previews.find((row) => row.key === unavailable.key),
  ).toMatchObject({
    blockers: ["unavailable"],
    evidence: null,
    nextActions: ["review-outcome"],
  });
  expect(result.previews.every((row) => row.promotion === undefined)).toBe(
    true,
  );
});

test("an eligible replacement verifier sees how to repair a revoked proof", async () => {
  const { call, env, send, verified } = fixture();
  const candidate = await verified("replace proof", 0);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    verifiers: ["user:replacement"],
    members: [
      ...policy.members,
      { principal: "user:replacement", team: "build" },
    ],
  });
  const verifier = await sign("replacement");
  const repair = await readHandover(await call(path, undefined, verifier));
  expect(repair.previews[0]).toMatchObject({
    blockers: ["verifier-not-independent"],
    nextActions: ["review-outcome", "register-evidence"],
  });
  expect(repair.previews[0]?.promotion).toBeUndefined();
  const reader = await sign("");
  const viewer = await readHandover(await call(path, undefined, reader));
  expect(viewer.previews[0]?.nextActions).toEqual(["review-outcome"]);
  expect(viewer.previews[0]?.blockers).toEqual(["verifier-not-independent"]);
  expect(viewer.previews[0]?.promotion).toBeUndefined();
  const dashboard = await (await call("/p/", undefined, verifier)).text();
  expect(dashboard).toContain("Register evidence");
  expect(dashboard).not.toContain('name="command"');
  const readOnly = await (await call("/p/", undefined, reader)).text();
  expect(readOnly).toContain("Review outcome");
  expect(readOnly).not.toContain("Register evidence");
  const replaced = await send(candidate.register, verifier);
  expect(replaced.status).toBe(200);
  const proof = Schema.decodeUnknownSync(Registered)(await replaced.json());
  expect(proof).not.toEqual({ evidence: candidate.promote.evidence });
  const recovered = await readHandover(await call(path, undefined, verifier));
  expect(recovered.previews[0]).toMatchObject({
    blockers: ["promotion-not-permitted"],
    nextActions: ["review-outcome"],
  });
  const operator = await readHandover(await call(path));
  expect(operator.previews[0]?.promotion).toMatchObject(proof);
  expect(operator.previews[0]?.nextActions).toEqual([
    "review-outcome",
    "promote",
  ]);
});

test("handover keeps substituted proof out of a receipt and offers registration only to a verifier", async () => {
  const { call, env, values, verified } = fixture();
  const candidate = await verified("candidate", 0);
  const unrelated = await verified("other", 0);
  const index = [...values].find(
    ([, value]) => value === candidate.promote.evidence,
  );
  if (!index) throw new Error("Missing candidate offer");
  values.set(index[0], unrelated.promote.evidence);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [...policy.members, { principal: "user:check", team: "build" }],
  });
  const operator = await readHandover(await call(path));
  const row = operator.previews.find(
    (preview) => preview.key === candidate.key,
  );
  expect(row).toMatchObject({
    evidence: null,
    blockers: ["evidence-mismatch"],
    nextActions: ["review-outcome"],
  });
  expect(row?.promotion).toBeUndefined();
  const verifier = await readHandover(
    await call(path, undefined, await sign("check")),
  );
  expect(
    verifier.previews.find((preview) => preview.key === candidate.key),
  ).toMatchObject({
    evidence: null,
    blockers: ["evidence-mismatch"],
    nextActions: ["review-outcome", "register-evidence"],
  });
});

test("handover wire schema binds promotion and rollback offers to their recorded inputs", () => {
  const promotion = {
    action: "promote",
    key: "a".repeat(32),
    evidence: "b".repeat(64),
    candidateHead: "c".repeat(40),
    generation: 2,
  } as const;
  const preview = {
    key: promotion.key,
    changeId: "CH-12",
    version: 1,
    proposalDigest: "d".repeat(64),
    head: "e".repeat(40),
    root: "site",
    expires: 1797776100000,
    artifactDigest: "f".repeat(64),
    url: "https://example.com/p/" + promotion.key + "/",
    evidence: {
      id: promotion.evidence,
      candidateHead: promotion.candidateHead,
    },
    outcome: "unknown",
    blockers: [],
    nextActions: ["review-outcome", "promote"],
  } as const;
  const state = {
    generation: promotion.generation,
    current: "1".repeat(64),
    previous: "2".repeat(64),
    rollbackEligible: true,
  };
  const currentEvidence = "3".repeat(64);
  const previousEvidence = "4".repeat(64);
  const handover: typeof Handover.Encoded = {
    previews: [{ ...preview, promotion }],
    production: { ...state, currentEvidence, previousEvidence },
    observation: "unknown",
  };
  expect(encode(decode(handover))).toEqual(handover);

  for (const change of [
    { key: "0".repeat(32) },
    { evidence: "0".repeat(64) },
    { candidateHead: "0".repeat(40) },
    { generation: 1 },
  ]) {
    expect(() =>
      decode({
        ...handover,
        previews: [{ ...preview, promotion: { ...promotion, ...change } }],
      }),
    ).toThrow();
  }
  expect(() => decode({ ...handover, previews: [preview] })).toThrow();
  expect(() =>
    decode({
      ...handover,
      previews: [{ ...preview, promotion, evidence: null }],
    }),
  ).toThrow();
  expect(() =>
    decode({
      ...handover,
      previews: [{ ...preview, promotion, nextActions: ["review-outcome"] }],
    }),
  ).toThrow();

  for (const production of [
    { ...state, previous: null, currentEvidence, previousEvidence },
    { ...state, previousEvidence },
    { ...state, currentEvidence },
  ]) {
    expect(() => decode({ ...handover, production })).toThrow();
    const ineligible = { ...production, rollbackEligible: false };
    expect(
      encode(decode({ ...handover, production: ineligible })).production,
    ).toEqual(ineligible);
  }
});
