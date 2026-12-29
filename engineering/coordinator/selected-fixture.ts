import { expect } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { Policy, verifier } from "../../src/hosts/access.ts";
import { gateway } from "../../src/hosts/gateway.ts";
import {
  Comparison,
  historyHeader,
  previewHeader,
} from "../../src/hosts/hosted-change.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import {
  Receipt,
  Registered,
  Report,
  Ticket,
  submissionDigest,
} from "../../src/hosts/release.ts";
import { Promote } from "../../src/release/index.ts";
import { candidate, comparison } from "../../tests/hosted-client-fixture.ts";
import { policy } from "../../tests/site-fixture.ts";
import type { Intent } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import type { identities } from "./identity-fixture.ts";
import { Rules } from "./permissions.ts";
import { activeCandidateKey, staticPlan } from "./proof.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { agent, human, observer, reviewer, runner } from "./signed-fixture.ts";

export const approver = "user:approver";
const changeScope = { organizationId: "example", projectId: "app" };
export const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
export const success = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  return yield* Effect.promise<unknown>(() => response.json());
});

export type Keys = Effect.Success<ReturnType<typeof identities>>;

export const choosePreview = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
  externalProducer?: string,
) {
  const access = yield* Schema.decodeEffect(Policy)({
    ...policy,
    issuer: keys.issuer,
    audience: keys.audience,
    runner,
    changeScope,
    members: [
      ...policy.members,
      { principal: approver, team: "ops" },
      ...(externalProducer
        ? [{ principal: externalProducer, team: "external" }]
        : []),
    ],
    grants: policy.grants.map((grant) =>
      grant.team === "review" ? { ...grant, production: "Viewer" } : grant,
    ),
  });
  const worker = gateway(
    verifier({ [customFetch]: () => Promise.resolve(new Response(keys.jwks)) }),
  );
  const env = { STORE: yield* host.bucket, ACCESS_POLICY: yield* json(access) };
  const request = Effect.fnUntraced(function* (
    who: string,
    path: string,
    input: unknown,
  ) {
    const body = yield* json(input);
    return new Request("https://example.test" + path, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
        "X-Laranja-Command": "1",
        [previewHeader]: "1",
        ...(path === "/p/change" ? { [historyHeader]: "1" } : {}),
        "Cf-Access-Jwt-Assertion": yield* keys.token(who),
      },
    });
  });
  const call = Effect.fnUntraced(function* (
    who: string,
    path: string,
    input: unknown,
  ) {
    const req = yield* request(who, path, input);
    return yield* success(yield* Effect.promise(() => worker.fetch(req, env)));
  });
  const change = (who: string, input: unknown) =>
    call(who, "/p/change", input).pipe(
      Effect.flatMap(Schema.decodeUnknownEffect(Comparison)),
    );
  const { proposal, proposalDigest } = comparison;
  const { changeId } = proposal;
  const sync = (expected: number, revision: string, generation: number) =>
    change(human, {
      action: "sync",
      expected,
      change: {
        scope: changeScope,
        changeId,
        proposals: [{ proposal, proposalDigest }],
        candidates: [
          {
            ...candidate,
            source: { ...candidate.source, scope: changeScope },
            revision,
            generation,
          },
        ],
        evidence: [],
        legacyImports: [],
        selections: [],
      },
    });
  const decide = (view: typeof Comparison.Type) => ({
    changeId,
    candidateId: candidate.candidateId,
    expected: view.sequence,
    review: view.review,
  });
  const reported = yield* sync(0, candidate.revision, 1);
  const approved = yield* change(approver, {
    ...decide(reported),
    action: "approve",
    reason: "Reviewed guide",
  });
  const chosen = yield* change(agent, {
    ...decide(approved),
    action: "select",
    reason: "Choose guide",
  });
  return { access, worker, env, request, call, change, chosen, decide, sync };
});
const issueProof = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { access, worker, env, request, call, change, chosen, decide, sync } =
    yield* choosePreview(host, keys);
  const { proposal, proposalDigest } = chosen;
  const { changeId } = proposal;
  const report = yield* Schema.decodeEffect(Report)({
    changeId,
    version: proposal.version,
    proposalDigest,
    root: candidate.root,
    head: candidate.revision,
  });
  const html = Buffer.from("<h1>Selected guide</h1>");
  const css = Buffer.from("h1 {color: orange}");
  const ticket = yield* Schema.decodeUnknownEffect(Ticket)(
    yield* call(agent, "/_release", {
      action: "preview",
      submission: submissionDigest(report),
      html: html.toString("base64"),
      css: css.toString("base64"),
      artifactDigest: bundleDigest(html, css),
    }),
  );
  const receipt = Receipt.make({ ...report, ...ticket });
  yield* call(agent, "/_release", { action: "record", receipt });
  const verified = yield* change(reviewer, {
    ...decide(chosen),
    action: "verify",
    receipt,
  });
  const candidateHead = "c".repeat(40);
  const { evidence } = yield* Schema.decodeUnknownEffect(Registered)(
    yield* call(reviewer, "/_release", {
      action: "register",
      receipt,
      candidateHead,
      generation: 0,
    }),
  );
  const promote = yield* Schema.decodeEffect(Promote)({
    action: "promote",
    key: receipt.key,
    candidateHead,
    evidence,
    generation: 0,
  });
  return {
    access,
    worker,
    env,
    request,
    promote,
    receipt,
    move: sync(verified.sequence, "d".repeat(40), 2),
  };
});

export const selected = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
  scope: typeof Scope.Type,
  revoked: readonly string[],
) {
  const proof = yield* issueProof(host, keys);
  const { access, request, promote, receipt } = proof;
  const target = yield* Schema.decodeEffect(Target)({
    scope,
    operation: "promotion",
    generation: 0,
    plan: yield* staticPlan(promote, receipt.artifactDigest),
  });
  const control = yield* host.control;
  const put = Effect.fnUntraced(function* (key: string, input: unknown) {
    const value = yield* json(input);
    yield* Effect.promise(() => control.put(key, value));
  });
  yield* put(activeCandidateKey(scope), {
    scope,
    generation: 0,
    currentHead: promote.candidateHead,
    evidence: promote.evidence,
    receipt,
    compatible: true,
  });
  const expires = (yield* Clock.currentTimeMillis) + 600_000;
  const rules = yield* Schema.decodeEffect(Rules)({
    scope,
    policy: access,
    observer,
    revoked,
    delegations: [],
    expiries: [human, approver, agent, reviewer, runner, observer].map(
      (principal) => ({ principal, expires }),
    ),
  });
  yield* put(scope + "/rules", rules);
  const run = Effect.fnUntraced(function* (
    who: string,
    action: typeof Intent.Type.action | "Rebuild",
    selectedTarget: typeof Target.Type = target,
  ) {
    return yield* host.request(
      scope,
      yield* request(who, action === "Rebuild" ? "/_recovery" : "/", {
        action,
        target: selectedTarget,
      }),
    );
  });
  return { ...proof, run, put, target, rules, evidence: promote.evidence };
});

// The gateway's namespace adapter forwards to the signed workerd host.
export const namespace = (host: CoordinatorRuntime) => ({
  getByName: (name: string) => ({
    fetch: (request: Request) =>
      Effect.runPromise(host.request(Scope.make(name), request)),
  }),
});
