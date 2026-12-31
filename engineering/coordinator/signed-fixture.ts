import { expect } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Evidence, Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import type { identities } from "./identity-fixture.ts";
import { Rules } from "./permissions.ts";
import {
  activeCandidateKey,
  verifiedEvidenceKey,
  staticArtifactKey,
  staticProof,
} from "./proof.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { site } from "./static-fixture.ts";

export const human = "user:owner";
export const agent = "service:bot.access";
export const reviewer = "user:check";
export const runner = "service:runner.access";
export const observer = "service:observer.access";
const defaultScope = Scope.make("example/app/production");
export const scope = defaultScope;
export const access = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  base: typeof Generation.Type = Generation.make(0),
  operation: typeof Target.Type.operation = Target.fields.operation.make(
    "promotion",
  ),
  scope: typeof Scope.Type = defaultScope,
) {
  const expires = (yield* Clock.currentTimeMillis) + 600_000;
  const candidate = yield* site("signed-candidate-" + base, base);
  const evidence = yield* Schema.decodeEffect(Evidence)({
    ...candidate.proof,
    receipt: { ...candidate.proof.receipt, expires },
  });
  const bytes = yield* Schema.encodeEffect(Schema.fromJsonString(Evidence))(
    evidence,
  );
  const proof = yield* staticProof(bytes);
  const target = yield* Schema.decodeEffect(Target)({
    scope,
    operation,
    generation: base,
    plan: {
      kind: "static",
      id: proof.promotionId,
      evidence: proof.id,
      release: proof.release,
    },
  });
  const policy: typeof Rules.Encoded.policy = {
    issuer: keys.issuer,
    audience: keys.audience,
    runner,
    verifiers: [reviewer],
    members: [
      { principal: human, team: "ops" },
      { principal: human, team: "build" },
      { principal: agent, team: "build" },
      { principal: reviewer, team: "build" },
    ],
    grants: [
      { team: "ops", production: "Admin", preview: "Admin" },
      { team: "build", production: null, preview: "Developer" },
    ],
  };
  const rules = yield* Schema.decodeEffect(Rules)({
    scope,
    policy,
    observer,
    revoked: [],
    expiries: [human, agent, reviewer, runner, observer].map((principal) => ({
      principal,
      expires,
    })),
    delegations: [
      {
        id: "delegate",
        agent,
        delegator: human,
        team: "build",
        operation: target.operation,
        generation: target.generation,
        plan: target.plan,
        expires,
      },
    ],
  });
  const put = Effect.fnUntraced(function* (key: string, body: unknown) {
    const value = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(body);
    const control = yield* host.control;
    yield* Effect.promise(() => control.put(key, value));
  });
  const control = yield* host.control;
  const active = {
    scope,
    generation: base,
    currentHead: evidence.candidateHead,
    evidence: proof.id,
    receipt: evidence.receipt,
    compatible: true,
  };
  yield* put(activeCandidateKey(scope), active);
  yield* Effect.promise(() =>
    control.put(verifiedEvidenceKey(scope, proof.id), bytes),
  );
  yield* Effect.promise(() =>
    control.put(staticArtifactKey(scope, proof.release), candidate.html),
  );
  const configure = (next: typeof Rules.Encoded) => put(scope + "/rules", next);
  yield* configure(rules);
  const post = Effect.fnUntraced(function* (
    who: string,
    body: unknown,
    destination: typeof Scope.Type = scope,
    path = "/",
  ) {
    const assertion = yield* keys.token(who);
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(body);
    return yield* host.request(
      destination,
      new Request("https://coordinator.test" + path, {
        method: "POST",
        body: encoded,
        headers: {
          "Cf-Access-Jwt-Assertion": assertion,
        },
      }),
    );
  });
  const run = (who: string, action: string) => post(who, { action, target });
  const status = (who: string, action: string) =>
    run(who, action).pipe(Effect.map((response) => response.status));
  const accepted = Effect.fnUntraced(function* (
    who: string,
    action: "Request" | "Approve" | "Start" | "Cancel",
    result: "reserved" | "approved" | "executing" | "cancelled",
  ) {
    const response = yield* run(who, action);
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toMatchObject(
      {
        actor: who,
        delegator: who === agent ? human : null,
        operation: target.operation,
        generation:
          action === "Start" ? target.generation + 1 : target.generation,
        result,
      },
    );
  });
  const approve = Effect.gen(function* () {
    yield* accepted(agent, "Request", "reserved");
    yield* accepted(reviewer, "Approve", "approved");
  });
  const observe = Effect.fnUntraced(function* (live: typeof Target.Type) {
    yield* put(scope + "/observation", {
      target: live,
      healthy: true,
      observer,
      observedAt: yield* Clock.currentTimeMillis,
    });
    const response = yield* post(observer, { action: "Observe", target: live });
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toMatchObject(
      { result: "verified", generation: live.generation },
    );
  });
  // Independent recovery reads the evidence and bundle retained in STORE.
  const archive = Effect.gen(function* () {
    const store = yield* host.bucket;
    const bundle = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )({ html: Buffer.from(candidate.html).toString("base64"), css: null });
    yield* Effect.promise(() => store.put("verified/" + proof.id, bytes));
    yield* Effect.promise(() => store.put("assets/" + proof.release, bundle));
  });
  const untouched = Effect.gen(function* () {
    const bucket = yield* host.bucket;
    expect((yield* Effect.promise(() => bucket.list())).objects).toHaveLength(
      0,
    );
    const namespace = yield* host.provider;
    const provider = yield* Effect.promise(() =>
      namespace
        .get(namespace.idFromName(scope))
        .fetch("https://provider.test/"),
    );
    expect(yield* Effect.promise<unknown>(() => provider.json())).toEqual({
      attempts: 0,
      switches: 0,
      target: null,
    });
  });
  return {
    put,
    bytes,
    html: candidate.html,
    rules,
    active,
    target,
    configure,
    post,
    recovery: (who: string, action: string, selected: typeof Target.Type) =>
      post(who, { action, target: selected }, scope, "/_recovery"),
    run,
    status,
    approve,
    accepted,
    observe,
    archive,
    untouched,
  };
});
