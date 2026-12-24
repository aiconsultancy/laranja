import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { Policy, verifier } from "../../src/hosts/access.ts";
import { gateway } from "../../src/hosts/gateway.ts";
import { Comparison } from "../../src/hosts/hosted-change.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import {
  Receipt,
  Registered,
  Report,
  Ticket,
  submissionDigest,
} from "../../src/hosts/release.ts";
import { Promote, State, initialState } from "../../src/release/index.ts";
import { candidate, comparison } from "../../tests/hosted-client-fixture.ts";
import { policy } from "../../tests/site-fixture.ts";
import type { Intent } from "./authority.ts";
import { Target } from "./delivery.ts";
import { matchesDesired, manifestKey, pointerKey } from "./desired.ts";
import { Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { HistoryRow } from "./journal.ts";
import { Rules } from "./permissions.ts";
import { activeCandidateKey, staticPlan, verifyPilot } from "./proof.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import {
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope as production,
} from "./signed-fixture.ts";

const approver = "user:approver";
const changeScope = { organizationId: "example", projectId: "app" };
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const success = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  return yield* Effect.promise<unknown>(() => response.json());
});

type Keys = Effect.Success<ReturnType<typeof identities>>;

const issueProof = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const access = yield* Schema.decodeEffect(Policy)({
    ...policy,
    issuer: keys.issuer,
    audience: keys.audience,
    runner,
    changeScope,
    members: [...policy.members, { principal: approver, team: "ops" }],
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
        "X-Laranja-Previews": "1",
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
    request,
    promote,
    receipt,
    move: sync(verified.sequence, "d".repeat(40), 2),
  };
});

const selected = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
  scope: typeof Scope.Type,
  revoked: readonly string[],
) {
  const { access, request, promote, receipt, move } = yield* issueProof(
    host,
    keys,
  );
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
  return { run, put, target, move, evidence: promote.evidence };
});

const cases = [
  "fresh",
  "moved",
  "missing receipt",
  "revoked approver",
  "other project",
  "existing writer",
] as const;
const release = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
  scenario: (typeof cases)[number],
) {
  // For a different project, the nomination, coordinator and rules all agree.
  // Only the project configured for Change selection belongs elsewhere.
  const scope =
    scenario === "other project"
      ? Scope.make("example/other/production")
      : production;
  const revoked = scenario === "revoked approver";
  const { run, put, target, move, evidence } = yield* selected(
    host,
    keys,
    scope,
    revoked ? [approver] : [],
  );
  const live = yield* Schema.decodeEffect(Target)({ ...target, generation: 1 });
  const store = yield* host.bucket;
  const provider = yield* host.provider;
  const status = Effect.promise(() =>
    provider
      .get(provider.idFromName(scope))
      .fetch("https://provider.test/")
      .then((response) => response.json()),
  );
  const unchanged = Effect.gen(function* () {
    for (const key of [pointerKey(scope), manifestKey(live)])
      expect(yield* Effect.promise(() => store.head(key))).toBeNull();
    expect(yield* status).toEqual({ attempts: 0, switches: 0, target: null });
  });
  const request = yield* run(human, "Request");
  if (revoked || scenario === "other project") {
    expect(request.status).toBe(revoked ? 403 : 409);
    return yield* unchanged;
  }

  expect(yield* success(request)).toMatchObject({ result: "reserved" });
  expect(yield* success(yield* run(reviewer, "Approve"))).toMatchObject({
    result: "approved",
  });
  expect(yield* success(yield* run(runner, "Start"))).toMatchObject({
    result: "executing",
  });
  if (scenario === "moved")
    expect((yield* move).selection?.current).toBe(false);
  if (scenario === "missing receipt")
    yield* Effect.promise(() => store.delete("receipts"));

  if (scenario === "existing writer") {
    const pointer = yield* json(initialState);
    yield* Effect.promise(() => store.put("release", pointer));
  }
  const delivery = yield* run(runner, "Deliver");
  if (scenario !== "fresh") {
    expect(delivery.status).toBe(409);
    return yield* unchanged;
  }
  expect(delivery.status).toBe(200);
  expect(yield* matchesDesired(store, live)).toBe(true);
  expect(yield* status).toEqual({ attempts: 1, switches: 1, target: live });
  yield* put(scope + "/observation", {
    target: live,
    observer,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  });
  expect(yield* success(yield* run(observer, "Observe", live))).toMatchObject({
    result: "verified",
  });
  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRow))(
    yield* success(yield* run(human, "Rebuild", live)),
  );
  expect(rows.map((row) => row.result)).toEqual([
    "reserved",
    "approved",
    "executing",
    "verified",
  ]);
  for (const row of rows) expect(row.plan).toEqual(target.plan);

  // The admitted release stays recoverable after the source moves, but a
  // missing proof must fail the retained-byte check.
  expect((yield* move).selection?.current).toBe(false);
  const retained = yield* Schema.decodeEffect(State)({
    generation: live.generation,
    current: live.plan.release,
    currentEvidence: evidence,
    previous: null,
  });
  yield* verifyPilot(store, retained);
  yield* Effect.promise(() => store.delete("verified/" + evidence));
  expect((yield* Effect.flip(verifyPilot(store, retained))).reason).toBe(
    "missing",
  );
});

test.each(cases)(
  "trusted delivery checks the gateway selection (%s)",
  (scenario) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime((host) => release(host, keys, scenario), keys.jwks);
      }),
    ),
  30_000,
);
