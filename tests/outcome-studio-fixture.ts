import { expect } from "bun:test";

import { Effect, Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import type { ProductionRelease } from "../src/hosts/environment-contract.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { readProjectRelease } from "../src/hosts/production-release.ts";
import { projectSession } from "../src/hosts/project-route.ts";
import { Registered, submissionDigest } from "../src/hosts/release.ts";
import { Proposal } from "../src/preview-plan/index.ts";
import { Receipt, Report, State, Ticket } from "../src/release/index.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

export const scope = comparison.scope;
const approver = await sign("approver");
const releaseVerifier = await sign("check");
const checker = await sign("reader");
export const publisher = await sign("");
export const reader = await sign("prod");
export const scopedPolicy = {
  ...policy,
  changeScope: scope,
  members: [...policy.members, { principal: "user:approver", team: "ops" }],
  verifiers: ["user:check", "user:reader"],
};
export const hour = 3_600_000;
export const epoch = Date.now();
export const window = { start: epoch - 4 * hour, end: epoch - 2 * hour };
export const goal = {
  metric: {
    id: "onboarding-completion",
    source: "onboarding-funnel",
    unit: "percent",
    window,
  },
  baselineBasisPoints: 5_000,
  targetBasisPoints: 5_750,
} satisfies NonNullable<typeof Proposal.Encoded.outcomeGoal>;
export const checks = {
  restore: "Reopen a draft saved at step two and continue at step three",
  secondDevice: "Return from a second device after 24 hours",
  fields: "Recover every field from both completed steps",
  otherApplicant: "Keep a second applicant out of the draft",
  grants: "Respect changed membership without granting new permissions",
  normal: "Finish in one visit without using recovery",
  expiry: "Stop restoring the draft at exactly 48 hours",
  identity: "Require the applicant’s verified human sign-in",
};

export const draft = {
  changeId: "C-24",
  version: 3,
  owner: "Jack",
  intent: "Reduce abandonment after an interruption",
  outcome: "Raise completion from 50% to 57.5%",
  constraints: [
    "Keep each draft private to its applicant under current organisation permissions.",
    "Use the existing sign-in provider.",
  ],
  examples: [
    checks.restore,
    checks.secondDevice,
    checks.fields,
    checks.otherApplicant,
    checks.grants,
    checks.normal,
    checks.expiry,
    checks.identity,
  ],
  evidence: ["Onboarding completion within 48 hours"],
  outcomeGoal: goal,
} satisfies typeof Proposal.Encoded;

export function studio(uploadedAt: number | null = epoch - 6 * hour) {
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
  return { env, values, call, send, promote, session, source, select };
}
