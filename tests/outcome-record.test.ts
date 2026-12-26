import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { projectSession } from "../src/hosts/project-route.ts";
import { Registered, submissionDigest } from "../src/hosts/release.ts";
import { Proposal } from "../src/preview-plan/index.ts";
import { Receipt, Report, State, Ticket } from "../src/release/index.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

const scope = comparison.scope;
const approver = await sign("approver");
const verifier = await sign("check");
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

function studio() {
  const { call, send, env, values } = fixture();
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
      verifier,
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
    status?: Effect.Effect<typeof State.Type, Response>,
  ) => {
    const request = new Request("https://example.com/p/changes", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
    const authenticate = Effect.suspend(() =>
      authorize(env.ACCESS_POLICY, request),
    );
    const state = () =>
      status ??
      Schema.decodeUnknownEffect(Schema.fromJsonString(State))(
        values.get("release"),
      ).pipe(Effect.mapError(() => new Response(null, { status: 503 })));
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
