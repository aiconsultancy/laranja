import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { environmentBinding } from "../src/hosts/environment-binding.ts";
import {
  type ProductionRelease,
  releaseServingByHeader,
} from "../src/hosts/environment-contract.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { outcomeRecords } from "../src/hosts/outcome-record.ts";
import { readProjectRelease } from "../src/hosts/production-release.ts";
import { projectSession } from "../src/hosts/project-route.ts";
import { Registered, submissionDigest } from "../src/hosts/release.ts";
import { Proposal } from "../src/preview-plan/index.ts";
import { Receipt, Report, State, Ticket } from "../src/release/index.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import {
  authorize,
  fixture,
  owner,
  policy,
  sign,
  worker,
} from "./site-fixture.ts";

const scope = comparison.scope;
const approver = await sign("approver");
const releaseVerifier = await sign("check");
const checker = await sign("reader");
const publisher = await sign("");
const reader = await sign("prod");
const scopedPolicy = {
  ...policy,
  changeScope: scope,
  members: [...policy.members, { principal: "user:approver", team: "ops" }],
  verifiers: ["user:check", "user:reader"],
};
const hour = 3_600_000;
const epoch = Date.now();
const window = { start: epoch - 4 * hour, end: epoch - 2 * hour };
const goal = {
  metric: {
    id: "onboarding-completion",
    source: "onboarding-funnel",
    unit: "percent",
    window,
  },
  baselineBasisPoints: 5_000,
  targetBasisPoints: 5_750,
} satisfies NonNullable<typeof Proposal.Encoded.outcomeGoal>;
const draft = {
  changeId: "C-24",
  version: 3,
  owner: "Jack",
  intent: "Reduce abandonment after an interruption",
  outcome: "Raise completion from 50% to 57.5%",
  constraints: [],
  examples: ["Resume sign-up on a second device"],
  evidence: ["Onboarding completion within 48 hours"],
  outcomeGoal: goal,
} satisfies typeof Proposal.Encoded;

function studio(uploadedAt: number | null = epoch - 6 * hour) {
  const { call, send, env, values } = fixture(
    uploadedAt === null ? undefined : () => new Date(uploadedAt),
  );
  env.ACCESS_POLICY = JSON.stringify(scopedPolicy);
  const change = async (input: unknown, principal?: string) => {
    const response = await call("/p/change", input, principal);
    expect(response.status).toBe(200);
    return Schema.decodeUnknownSync(Comparison)(await response.json());
  };
  const source = async (
    proposal: typeof Proposal.Encoded,
    revision = candidate.revision,
    generation = 1,
    expected = 0,
  ) => {
    const bytes = JSON.stringify(proposal, null, 2) + "\n";
    return change({
      action: "sync",
      expected,
      change: {
        scope,
        changeId: proposal.changeId,
        proposals: [{ proposal, proposalDigest: sha(bytes) }],
        candidates: [{ ...candidate, revision, generation }],
        evidence: [],
        legacyImports: [],
        selections: [],
      },
    });
  };
  const select = async (view: typeof Comparison.Type) => {
    const decision = {
      changeId: view.proposal.changeId,
      candidateId: candidate.candidateId,
      reason: "Checked the published revision and proposal",
    };
    const approved = await change(
      {
        ...decision,
        action: "approve",
        expected: view.sequence,
        review: view.review,
      },
      approver,
    );
    return change(
      {
        ...decision,
        action: "select",
        expected: approved.sequence,
        review: approved.review,
      },
      publisher,
    );
  };
  const promote = async (
    proposal: typeof Proposal.Encoded,
    generation: number,
  ) => {
    const view = await select(await source(proposal));
    const { changeId, version } = view.proposal;
    const report = Report.make({
      changeId,
      version,
      proposalDigest: view.proposalDigest,
      head: view.candidates[0].pin.revision,
      root: view.candidates[0].pin.root,
    });
    const html = `<h1>Onboarding release ${generation + 1}</h1>`;
    const stage = await send(
      {
        action: "preview",
        submission: submissionDigest(report),
        html: Buffer.from(html).toString("base64"),
        css: null,
        artifactDigest: sha("index.html " + sha(html) + "\n"),
      },
      publisher,
    );
    expect(stage.status).toBe(200);
    const ticket = Schema.decodeUnknownSync(Ticket)(await stage.json());
    const receipt = Receipt.make({ ...report, ...ticket });
    expect((await send({ action: "record", receipt }, publisher)).status).toBe(
      200,
    );
    const verified = await change(
      {
        action: "verify",
        changeId,
        candidateId: candidate.candidateId,
        expected: view.sequence,
        review: view.review,
        receipt,
      },
      checker,
    );
    const candidateHead = sha("integration-" + html);
    const registered = await send(
      {
        action: "register",
        receipt,
        generation,
        candidateHead,
      },
      releaseVerifier,
    );
    expect(registered.status).toBe(200);
    const { evidence } = Schema.decodeUnknownSync(Registered)(
      await registered.json(),
    );
    const response = await send(
      {
        action: "promote",
        key: ticket.key,
        generation,
        candidateHead,
        evidence,
      },
      owner,
    );
    expect(response.status).toBe(200);
    const state = Schema.decodeUnknownSync(State)(await response.json());
    return {
      verified,
      receipt,
      release: {
        changeId,
        release: ticket.artifactDigest,
        generation: state.generation,
      },
    };
  };
  const session = (
    token = owner,
    status?: Effect.Effect<ProductionRelease, Response>,
  ) => {
    const request = new Request("https://example.com/p/changes", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    const authenticate = Effect.suspend(() =>
      authorize(env.ACCESS_POLICY, request),
    );
    const state = () => status ?? readProjectRelease(env.STORE, undefined);
    return Effect.runPromise(
      authenticate.pipe(
        Effect.map(
          (actor) =>
            projectSession(
              env.STORE,
              actor,
              { signal: request.signal, environment: undefined, authenticate },
              state,
              () => Effect.fail(new Response(null, { status: 404 })),
            ).outcomes,
        ),
      ),
    );
  };
  return { env, values, send, promote, session, source, select };
}

const outcomeKeys = (values: ReadonlyMap<string, string>) =>
  Array.from(values.keys()).filter((key) => key.startsWith("outcomes/"));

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
