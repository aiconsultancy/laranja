import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Evidence, Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance } from "./desired.ts";
import { Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { rehearse } from "./migration-fixture.ts";
import { Rules } from "./permissions.ts";
import {
  activeCandidateKey,
  verifiedEvidenceKey,
  staticArtifactKey,
  staticProof,
} from "./proof.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import { site } from "./static-fixture.ts";

const human = "user:owner";
const agent = "service:bot.access";
const reviewer = "user:check";
const runner = "service:runner.access";
const observer = "service:observer.access";
const scope = Scope.make("example/app/production");
const access = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  base: typeof Generation.Type = Generation.make(0),
) {
  const expires = (yield* Clock.currentTimeMillis) + 600_000;
  const candidate = yield* site("signed-candidate", base);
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
    operation: "promotion",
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
    epoch?: string,
  ) {
    const assertion = yield* keys.token(who);
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(body);
    return yield* host.request(
      destination,
      new Request("https://coordinator.test/", {
        method: "POST",
        body: encoded,
        headers: {
          "Cf-Access-Jwt-Assertion": assertion,
          ...(epoch ? { "X-Laranja-Epoch": epoch } : {}),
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
    run,
    status,
    approve,
    accepted,
    untouched,
  };
});

test(
  "delegated release rechecks the grant and the authenticated caller before replay and execution",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                post,
                approve,
                accepted,
                untouched,
                rules,
                configure,
                status,
                target,
              } = yield* access(host, keys);
              expect(
                (yield* host.request(
                  scope,
                  new Request("https://coordinator.test/"),
                )).status,
              ).toBe(405);
              expect(
                (yield* post(agent, {
                  action: "Request",
                  target,
                  allowed: true,
                  actor: human,
                })).status,
              ).toBe(400);
              expect(
                (yield* post(agent, { _tag: "Decide", input: {} })).status,
              ).toBe(400);
              expect(
                (yield* post(
                  agent,
                  { action: "Request", target },
                  Scope.make("example/other/production"),
                )).status,
              ).toBe(403);
              yield* approve;
              expect(yield* status(agent, "Start")).toBe(403);
              expect(yield* status(human, "Request")).toBe(403);
              const control = yield* host.control;
              yield* Effect.promise(() => control.delete(scope + "/rules"));
              expect(yield* status(agent, "Request")).toBe(403);
              expect(yield* status(runner, "Start")).toBe(403);
              yield* configure({
                ...rules,
                delegations: rules.delegations.map((row) => ({
                  ...row,
                  id: "replacement",
                })),
              });
              expect(yield* status(agent, "Request")).toBe(403);
              yield* configure({ ...rules, delegations: [] });
              yield* host.restart;
              expect(yield* status(agent, "Request")).toBe(403);
              expect(yield* status(runner, "Start")).toBe(403);
              yield* untouched;
              yield* accepted(human, "Cancel", "cancelled");
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test(
  "only the runner may deliver an approved revision and only the independent observer can settle it",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const {
                post,
                put,
                target,
                approve,
                accepted,
                status,
                untouched,
                active,
                configure,
                rules,
                run,
              } = yield* access(host, keys);
              yield* approve;
              yield* host.restart;
              expect(
                (yield* post(runner, {
                  action: "Start",
                  target: { ...target, generation: 1 },
                })).status,
              ).toBe(409);
              expect(
                (yield* post(runner, {
                  action: "Start",
                  target: {
                    ...target,
                    plan: { ...target.plan, release: "other" },
                  },
                })).status,
              ).toBe(409);
              yield* put(activeCandidateKey(scope), {
                ...active,
                currentHead: "b".repeat(40),
              });
              expect(yield* status(runner, "Start")).toBe(409);
              yield* untouched;
              yield* put(activeCandidateKey(scope), active);
              yield* accepted(runner, "Start", "executing");
              expect(yield* status(agent, "Deliver")).toBe(403);
              yield* put(activeCandidateKey(scope), {
                ...active,
                compatible: false,
              });
              expect(yield* status(runner, "Deliver")).toBe(409);
              yield* untouched;
              yield* put(activeCandidateKey(scope), active);
              expect(yield* status(runner, "Deliver")).toBe(200);
              yield* host.restart;
              expect(yield* status(runner, "Deliver")).toBe(200);
              // Removing the original authority must not hide a completed switch.
              yield* configure({ ...rules, revoked: [human] });
              expect(yield* status(runner, "Deliver")).toBe(200);
              expect(yield* status(agent, "Request")).toBe(403);
              yield* configure(rules);
              const live = { ...target, generation: target.generation + 1 };
              const observe = { action: "Observe", target: live };
              expect((yield* post(runner, observe)).status).toBe(403);
              expect(
                (yield* post(observer, { ...observe, healthy: true })).status,
              ).toBe(400);
              expect((yield* post(observer, observe)).status).toBe(403);
              const report = {
                target: live,
                observer,
                observedAt: 1,
                healthy: true,
              };
              yield* put(scope + "/observation", {
                ...report,
                observedAt: (yield* Clock.currentTimeMillis) + 60_000,
              });
              expect((yield* post(observer, observe)).status).toBe(409);
              yield* put(scope + "/observation", report);
              expect((yield* post(observer, observe)).status).toBe(409);
              yield* put(scope + "/observation", {
                ...report,
                observedAt: yield* Clock.currentTimeMillis,
              });
              const settled = yield* post(observer, observe);
              expect(settled.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => settled.json()),
              ).toMatchObject({
                result: "verified",
                actor: observer,
                generation: 1,
              });
              const replay = yield* run(agent, "Request");
              expect(replay.status).toBe(200);
              expect(
                yield* Effect.promise<unknown>(() => replay.json()),
              ).toMatchObject({
                result: "reserved",
                actor: agent,
                delegator: human,
                generation: 0,
              });
              expect(yield* status(runner, "Deliver")).toBe(409);
              const namespace = yield* host.provider;
              const provider = yield* Effect.promise(() =>
                namespace
                  .get(namespace.idFromName(scope))
                  .fetch("https://provider.test/"),
              );
              expect(
                yield* Effect.promise<unknown>(() => provider.json()),
              ).toEqual({ attempts: 1, switches: 1, target: live });
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test(
  "expiry, revocation and replacing a policy block a pending switch across restart",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        for (const phase of ["Start", "Deliver"] as const) {
          yield* withRuntime(
            (host) =>
              Effect.gen(function* () {
                const {
                  approve,
                  accepted,
                  rules,
                  configure,
                  status,
                  untouched,
                } = yield* access(host, keys);
                yield* approve;
                if (phase === "Deliver")
                  yield* accepted(runner, "Start", "executing");
                const expired = rules.expiries.map((row) =>
                  row.principal === reviewer ? { ...row, expires: 1 } : row,
                );
                yield* configure({ ...rules, expiries: expired });
                yield* host.restart;
                expect(yield* status(runner, phase)).toBe(403);
                expect(yield* status(reviewer, "Approve")).toBe(403);
                yield* configure({ ...rules, revoked: [human] });
                expect(yield* status(runner, phase)).toBe(403);
                expect(yield* status(agent, "Request")).toBe(403);
                yield* configure({ ...rules, revoked: [agent] });
                expect(yield* status(runner, phase)).toBe(403);
                yield* configure(rules);
                expect(yield* status(runner, phase)).toBe(403);
                yield* untouched;
              }),
            keys.jwks,
          );
        }
      }),
    ),
  30000,
);

test(
  "after a pointer write, revoking the approver still prevents the provider call",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const { rules, configure, status, target, accepted } =
                yield* access(host, keys);
              yield* accepted(human, "Request", "reserved");
              yield* accepted(reviewer, "Approve", "approved");
              yield* accepted(runner, "Start", "executing");
              const live = yield* Schema.decodeEffect(Target)({
                ...target,
                generation: 1,
              });
              expect(
                yield* advance(
                  yield* host.bucket,
                  null,
                  live,
                  false,
                  Effect.void,
                ),
              ).toBe("ready");
              yield* configure({ ...rules, revoked: [reviewer] });
              yield* host.restart;
              expect(yield* status(runner, "Deliver")).toBe(403);
              const namespace = yield* host.provider;
              const response = yield* Effect.promise(() =>
                namespace
                  .get(namespace.idFromName(scope))
                  .fetch("https://provider.test/"),
              );
              expect(
                yield* Effect.promise<unknown>(() => response.json()),
              ).toEqual({ attempts: 0, switches: 0, target: null });
            }),
          keys.jwks,
        );
      }),
    ),
  30000,
);

test.each(["new", "interrupted"] as const)(
  "an existing release moves to one fenced coordinator and back (Pause %s)",
  (pauseMode) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const fixture = yield* access(host, keys, Generation.make(17));
              yield* rehearse(host, keys, fixture, pauseMode);
            }),
          keys.jwks,
          scope,
        );
      }),
    ),
  30000,
);
