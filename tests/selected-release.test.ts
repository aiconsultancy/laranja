import { expect, test } from "bun:test";

import { Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { Handover } from "../src/hosts/handover.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import {
  Receipt,
  Registered,
  Report,
  Ticket,
  submissionDigest,
} from "../src/hosts/release.ts";
import { Promote } from "../src/release/index.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { fixture, policy, sign } from "./site-fixture.ts";

const { scope, proposal, proposalDigest } = comparison;
const { changeId } = proposal;
const alternate = {
  ...candidate,
  candidateId: "alternate",
  source: { ...candidate.source, ref: "refs/heads/alternate" },
};
const scoped = {
  ...policy,
  changeScope: scope,
  verifiers: ["user:check", "user:reader"],
  members: [...policy.members, { principal: "user:approver", team: "ops" }],
};
const previewVerifier = await sign("reader");
const releaseVerifier = await sign("check");
const selector = await sign("");
const approver = await sign("approver");
const candidateHead = sha("integrated with a documentation update");

function workspace(site = fixture()) {
  const { env, call, send } = site;
  env.ACCESS_POLICY = JSON.stringify(scoped);
  const propose = async (input: unknown, principal?: string) => {
    const response = await call("/p/change", input, principal);
    expect(response.status).toBe(200);
    return Schema.decodeUnknownSync(Comparison)(await response.json());
  };
  const sync = (expected = 0, current = candidate, other = alternate) =>
    propose({
      action: "sync",
      expected,
      change: {
        scope,
        changeId,
        proposals: [{ proposal, proposalDigest }],
        candidates: [current, other],
        evidence: [],
        legacyImports: [],
        selections: [],
      },
    });
  const choose = async (
    view: typeof Comparison.Type,
    id = candidate.candidateId,
  ) => {
    const common = {
      changeId,
      candidateId: id,
      reason: "Checked the welcome page",
    };
    const approved = await propose(
      {
        ...common,
        action: "approve",
        expected: view.sequence,
        review: view.review,
      },
      approver,
    );
    return propose(
      {
        ...common,
        action: "select",
        expected: approved.sequence,
        review: approved.review,
      },
      selector,
    );
  };
  const verify = (
    view: typeof Comparison.Type,
    receipt: typeof Receipt.Type,
    id = candidate.candidateId,
  ) =>
    propose(
      {
        action: "verify",
        changeId,
        candidateId: id,
        expected: view.sequence,
        review: view.review,
        receipt,
      },
      previewVerifier,
    );
  const publish = async (
    html = "Selected guide",
    head = candidate.revision,
  ) => {
    const report = Schema.decodeSync(Report)({
      changeId,
      version: proposal.version,
      proposalDigest,
      root: candidate.root,
      head,
    });
    const preview = await send(
      {
        action: "preview",
        submission: submissionDigest(report),
        html: Buffer.from(html).toString("base64"),
        css: null,
        artifactDigest: sha("index.html " + sha(html) + "\n"),
      },
      selector,
    );
    expect(preview.status).toBe(200);
    const ticket = Schema.decodeUnknownSync(Ticket)(await preview.json());
    const receipt = Receipt.make({ ...report, ...ticket });
    expect((await send({ action: "record", receipt }, selector)).status).toBe(
      200,
    );
    return receipt;
  };
  const register = (receipt: typeof Receipt.Type, generation = 0) =>
    send(
      { action: "register", receipt, generation, candidateHead },
      releaseVerifier,
    );
  const proof = async (receipt: typeof Receipt.Type, generation = 0) => {
    const response = await register(receipt, generation);
    expect(response.status).toBe(200);
    const { evidence } = Schema.decodeUnknownSync(Registered)(
      await response.json(),
    );
    return Schema.decodeSync(Promote)({
      action: "promote",
      key: receipt.key,
      generation,
      candidateHead,
      evidence,
    });
  };
  const handover = async (receipt: typeof Receipt.Type) => {
    const response = await call("/p/handover");
    expect(response.status).toBe(200);
    const { previews } = Schema.decodeUnknownSync(Handover)(
      await response.json(),
    );
    const row = previews.find(
      (p) => p.key === receipt.key && p.head === receipt.head,
    );
    if (!row) throw new Error("Missing active receipt");
    return row;
  };
  return { ...site, sync, choose, publish, verify, register, proof, handover };
}

test("scoped registration needs an independently selected and verified exact receipt", async () => {
  const { sync, publish, register, choose, verify, proof, handover } =
    workspace();
  const ticket = await publish();
  expect((await register(ticket)).status).toBe(412);
  const reported = await sync();
  const checked = await verify(reported, ticket);
  expect((await register(ticket)).status).toBe(412);
  const selected = await choose(checked);
  expect(selected.selection?.current).toBe(true);
  const differentHead = await publish("Selected guide", sha("other revision"));
  expect(differentHead.key).toBe(ticket.key);
  const differentTicket = await publish("Same revision, other bytes");
  expect(differentTicket.head).toBe(ticket.head);
  expect(differentTicket.key).not.toBe(ticket.key);
  expect((await register(differentHead)).status).toBe(412);
  expect((await register(differentTicket)).status).toBe(412);
  const promote = await proof(ticket);
  expect((await handover(ticket)).promotion).toEqual(promote);
});

test("a selection alone cannot register bytes checked against another candidate", async () => {
  const { sync, choose, verify, publish, register } = workspace();
  const ticket = await publish();
  const selected = await choose(await sync());
  expect((await register(ticket)).status).toBe(412);
  const checked = await verify(selected, ticket, alternate.candidateId);
  expect(checked.candidates[1]?.preview?.status).toBe("verified");
  expect((await register(ticket)).status).toBe(412);
});

async function ready() {
  const site = workspace();
  const ticket = await site.publish();
  const view = await site.verify(await site.choose(await site.sync()), ticket);
  const promote = await site.proof(ticket);
  expect((await site.handover(ticket)).promotion).toEqual(promote);
  const withheld = async () => {
    const row = await site.handover(ticket);
    expect(row.promotion).toBeUndefined();
    expect(row.nextActions).not.toContain("promote");
    expect((await site.send(promote)).status).toBe(412);
    const status = await site.send({ action: "status" });
    expect(status.status).toBe(200);
    expect(await status.json()).toMatchObject({ generation: 0, current: null });
  };
  return { ...site, view, ticket, promote, withheld };
}

for (const removed of ["user:approver", "service:bot.access", "user:reader"]) {
  test(
    "promotion checks live permissions after revoking " + removed,
    async () => {
      const { env, withheld, register, ticket } = await ready();
      env.ACCESS_POLICY = JSON.stringify({
        ...scoped,
        members: scoped.members.filter(
          (member) => member.principal !== removed,
        ),
      });
      await withheld();
      expect((await register(ticket)).status).toBe(412);
    },
  );
}

test("selecting a different candidate with the same revision and ticket invalidates old evidence", async () => {
  const { choose, verify, proof, view, ticket, promote, withheld } =
    await ready();
  const alternateView = await verify(view, ticket, alternate.candidateId);
  await choose(alternateView, alternate.candidateId);
  await withheld();
  expect((await proof(ticket)).evidence).not.toBe(promote.evidence);
});

test("promotion sees a source move during the artefact read", async () => {
  const { env, send, ticket, view, sync, promote } = await ready();
  const read = env.STORE.get.bind(env.STORE);
  let moved = false;
  env.STORE.get = async (key) => {
    const item = await read(key);
    if (!moved && key === "assets/" + ticket.artifactDigest) {
      moved = true;
      const updated = await sync(view.sequence, {
        ...candidate,
        revision: sha("new head"),
        generation: 2,
      });
      expect(updated.selection?.current).toBe(false);
    }
    return item;
  };
  const result = await send(promote);
  expect(moved).toBe(true);
  expect(result.status).toBe(412);
  expect(await (await send({ action: "status" })).json()).toMatchObject({
    generation: 0,
    current: null,
  });
});

test("A to B to A needs new release evidence even after fresh review and verification", async () => {
  const { sync, view, ticket, withheld, choose, verify, proof, promote } =
    await ready();
  const moved = await sync(view.sequence, {
    ...candidate,
    revision: sha("B"),
    generation: 2,
  });
  const returned = await sync(moved.sequence, { ...candidate, generation: 3 });
  expect(returned.selection?.current).toBe(false);
  await withheld();
  const fresh = await verify(await choose(returned), ticket);
  expect(fresh.selection?.current).toBe(true);
  await withheld();
  expect((await proof(ticket)).evidence).not.toBe(promote.evidence);
});

test("switching away and back to the same selection requires a new proof", async () => {
  const { choose, view, withheld, ticket, proof, promote } = await ready();
  const other = await choose(view, alternate.candidateId);
  const fresh = await choose(other);
  expect(fresh.selection).toEqual(view.selection);
  await withheld();
  expect((await proof(ticket)).evidence).not.toBe(promote.evidence);
});

test("replacing an attached preview invalidates the old offer and release request", async () => {
  const { publish, verify, view, withheld, register, ticket } = await ready();
  const replacement = await publish("Replacement");
  await verify(view, replacement);
  await withheld();
  expect((await register(ticket)).status).toBe(412);
  expect((await register(replacement)).status).toBe(200);
});

test("scoped evidence cannot be used after removing or switching the project", async () => {
  const { env, withheld } = await ready();
  env.ACCESS_POLICY = JSON.stringify(policy);
  await withheld();
  env.ACCESS_POLICY = JSON.stringify({
    ...scoped,
    changeScope: { ...scope, projectId: "other" },
  });
  await withheld();
});

test("a proof issued before activation cannot bypass selection on an enabled project", async () => {
  const site = fixture();
  const pending = await site.verified("Unchecked", 0);
  const { handover, send } = workspace(site);
  expect((await send(pending.register, releaseVerifier)).status).toBe(412);
  expect((await handover(pending.register.receipt)).promotion).toBeUndefined();
  expect((await send(pending.promote)).status).toBe(412);
});

test("a different integration revision can ship and roll back to a legacy release after approval loss", async () => {
  const site = fixture();
  const prior = await site.verified("Prior", 0);
  expect((await site.send(prior.promote)).status).toBe(200);
  const { sync, choose, verify, proof, publish, send, call, env } =
    workspace(site);
  const ticket = await publish();
  const selected = await verify(await choose(await sync()), ticket);
  const command = await proof(ticket, 1);
  // An unrelated source advances the journal without invalidating the selection.
  const updated = await sync(selected.sequence, candidate, {
    ...alternate,
    revision: sha("new alternate"),
    generation: 2,
  });
  expect(updated.review).not.toBe(selected.review);
  expect(updated.selection).toEqual(selected.selection);
  expect((await proof(ticket, 1)).evidence).toBe(command.evidence);
  expect(command.candidateHead).not.toBe(ticket.head);
  expect((await send(command)).status).toBe(200);
  expect(await (await call("/")).text()).toBe("Selected guide");
  env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
  expect((await send({ action: "rollback", generation: 2 })).status).toBe(200);
  expect(await (await call("/")).text()).toBe("Prior");
});

test("missing and damaged Change journals fail closed, including the direct release API", async () => {
  const { values, promote, ticket, handover, register, send, withheld } =
    await ready();
  const key = [...values.keys()].find((k) => k.startsWith("changes/"));
  if (!key) throw new Error("Missing Change journal");
  values.set(key, "{");
  expect((await register(ticket)).status).toBe(503);
  expect((await handover(ticket)).blockers).toEqual(["unavailable"]);
  expect((await send(promote)).status).toBe(503);
  values.delete(key);
  await withheld();
  expect((await register(ticket)).status).toBe(412);
  const injected = await send(
    {
      action: "register",
      receipt: ticket,
      candidateHead,
      generation: 0,
      selection: {},
    },
    releaseVerifier,
  );
  expect(injected.status).toBe(400);
});

test("a previous scoped release stays recoverable after the journal disappears", async () => {
  const { send, call, view, promote, publish, verify, proof, values } =
    await ready();
  expect((await send(promote)).status).toBe(200);
  const replacement = await publish("Updated guide");
  await verify(view, replacement);
  expect((await send(await proof(replacement, 1))).status).toBe(200);
  for (const key of values.keys())
    if (key.startsWith("changes/")) values.delete(key);
  expect((await send({ action: "rollback", generation: 2 })).status).toBe(200);
  expect(await (await call("/")).text()).toBe("Selected guide");
});
