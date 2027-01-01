import { expect, test } from "bun:test";

import { Clock, Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { image, sha } from "../../src/hosts/build.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import {
  PlatformRelease,
  platformTarget,
} from "../../src/hosts/platform-evidence.ts";
import { evidencePath } from "../../src/hosts/release-evidence.ts";
import { UpdateId } from "../../src/hosts/runner.ts";
import { SelfManifest } from "../../src/hosts/self-build.ts";
import {
  approval,
  checkSwitch,
  Deployment,
  observedSwitch,
  Update,
  Version,
} from "../../src/hosts/self-update.ts";
import {
  observeVersion,
  readGatewayVersion,
} from "../../src/hosts/verify-self.ts";
import { EvidenceId } from "../../src/release/index.ts";
import { fixture, sign, worker } from "../../tests/site-fixture.ts";
import { Target } from "./delivery.ts";
import { Environment, Generation, ReleaseId } from "./environment.ts";
import { approve, observe, request, start } from "./fixture.ts";
import { identities } from "./identity-fixture.ts";
import { accept, refuse } from "./prediction.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import { json as encode, namespace, selected } from "./selected-fixture.ts";
import {
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope as production,
} from "./signed-fixture.ts";

const scope = "example/gateway/production";
// A service with the same direct production Admin grant as the human.
const promoter = "service:promoter.access";
const before = Version.make("11111111-1111-4111-8111-111111111111");
const next = Version.make("22222222-2222-4222-8222-222222222222");
const previous = Deployment.fields.id.make(
  "33333333-3333-4333-8333-333333333333",
);
const active = Deployment.fields.id.make(
  "44444444-4444-4444-8444-444444444444",
);
const restored = Deployment.fields.id.make(
  "55555555-5555-4555-8555-555555555555",
);
function deployment(
  id: typeof Deployment.Type.id,
  version: typeof Version.Type,
) {
  return Deployment.make({
    id,
    versions: [{ version_id: version, percentage: 100 }],
  });
}

// Match stage-self's byte encoding, including the field order of the decoded Update.
const approvalOf = Effect.fnUntraced(function* (update: Update) {
  const bytes = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(update);
  return approval.make(sha(Buffer.from(bytes)));
});
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(SelfManifest));
const encodeDeployment = Schema.encodeEffect(Schema.fromJsonString(Deployment));

const stage = Effect.gen(function* () {
  const account = sha("account").slice(0, 32);
  const head = sha("source");
  const fingerprint = sha("inputs");
  const moduleDigest = sha("gateway");
  const update = yield* Schema.decodeEffect(Update)({
    account,
    worker: sha("worker").slice(0, 32),
    name: "laranja-example",
    bucket: "private-store",
    previous: deployment(previous, before),
    recoveryDigest: sha("original gateway"),
    next,
    manifest: {
      head,
      fingerprint,
      moduleDigest,
      cliDigest: sha("cli"),
      arch: "x64",
      os: "linux",
      image,
    },
    lease: {
      nonce: sha("preview").slice(0, 32),
      branch: "main",
      head,
      account,
      zone: "example.com",
      fingerprint,
      digest: moduleDigest,
      expires: 3600000,
      phase: "ready",
      resources: { domain: "preview", application: "app", token: "probe-id" },
    },
  });
  const id = yield* approvalOf(update);
  // The updater approves the exact plan bytes. The trial also names the
  // archived manifest separately so an evidence substitution is detectable.
  const plan = {
    id,
    release: update.manifest.moduleDigest,
    evidence: EvidenceId.make(sha(yield* encodeManifest(update.manifest))),
  };
  const initial = yield* Schema.decodeEffect(Environment.definition.state)({
    _tag: "idle",
    generation: 17,
    live: update.recoveryDigest,
  });
  const reserved = yield* accept(initial, { ...request, scope, plan });
  const approved = yield* accept(reserved, { ...approve, scope, plan });
  const promotion = {
    active: deployment(active, next),
    parent: update.previous,
    message: "Laranja promote " + id,
  };
  return { update, plan, approved, promotion };
});

test("gateway admission binds the approved installation, archived pair and deployment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { update, plan, approved, promotion } = yield* stage;
      const changed = Update.make({
        ...update,
        worker: Update.fields.worker.make(sha("other").slice(0, 32)),
      });
      const replacement = SelfManifest.make({
        ...update.manifest,
        cliDigest: SelfManifest.fields.cliDigest.make(sha("other CLI")),
      });
      for (const altered of [changed, { ...update, manifest: replacement }]) {
        const id = yield* approvalOf(altered);
        expect(
          observedSwitch(
            promotion,
            update.previous,
            next,
            "Laranja promote " + id,
          ),
        ).toBe(false);
        yield* refuse(
          approved,
          { ...start, scope, plan: { ...plan, id } },
          "drift",
        );
      }
      const evidence = EvidenceId.make(sha(yield* encodeManifest(replacement)));
      yield* refuse(
        approved,
        { ...start, scope, plan: { ...plan, evidence } },
        "drift",
      );
      for (const live of [
        deployment(active, before),
        deployment(previous, next),
      ]) {
        const fresh = checkSwitch(live, update.previous, next, undefined);
        expect(fresh).toBe(false);
        yield* refuse(
          approved,
          { ...start, scope, plan, action: { ...start.action, fresh } },
          "stale",
        );
      }
    }),
  ));

const route = Effect.fnUntraced(function* (
  subject: "reader" | "prod",
  version: typeof Version.Type,
) {
  const token = yield* Effect.promise(() => sign(subject));
  const site = fixture();
  const response = yield* Effect.promise(() =>
    worker.fetch(
      new Request("https://example.com/p/gateway-version", {
        headers: { "Cf-Access-Jwt-Assertion": token },
      }),
      { ...site.env, CF_VERSION_METADATA: { id: version } },
    ),
  );
  expect(site.values.size).toBe(0);
  const body = yield* Effect.promise(() => response.bytes());
  return {
    actor: "user:" + subject,
    status: response.status,
    read: readGatewayVersion(response.status, Stream.make(body)),
  };
});

const probe = Effect.fnUntraced(function* (
  expected: typeof Version.Type,
  serving: typeof Version.Type,
) {
  const read = Effect.gen(function* () {
    const reply = yield* route("prod", serving);
    expect(reply.status).toBe(200);
    const version = yield* reply.read;
    // Advance the virtual clock after each asynchronous gateway read.
    yield* Effect.forkChild(TestClock.adjust("1250 millis"));
    return version;
  });
  return yield* Effect.result(observeVersion(expected, read));
});

test("confirm the exact gateway switch and independently recover the retained version in a new generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { update, plan, approved, promotion } = yield* stage;
      const fresh = checkSwitch(
        update.previous,
        update.previous,
        next,
        undefined,
      );
      expect(fresh).toBe(true);
      const executing = yield* accept(approved, {
        ...start,
        scope,
        plan,
        action: { ...start.action, fresh },
      });
      expect(executing.live).toBe(ReleaseId.make(update.recoveryDigest));
      const confirm = { ...observe, scope, plan };
      for (const history of [
        { ...promotion, parent: undefined },
        { ...promotion, message: "Laranja promote " + sha("different plan") },
        { ...promotion, active: deployment(active, before) },
      ]) {
        const confirmed = observedSwitch(
          history,
          update.previous,
          next,
          promotion.message,
        );
        expect(confirmed).toBe(false);
        yield* refuse(
          executing,
          { ...confirm, action: { ...observe.action, fresh: confirmed } },
          "stale",
        );
      }

      const denied = yield* route("reader", next);
      expect(denied.status).toBe(403);
      yield* refuse(
        executing,
        { ...confirm, actor: denied.actor, allowed: denied.status === 200 },
        "denied",
      );
      const confirmed = observedSwitch(
        promotion,
        update.previous,
        next,
        promotion.message,
      );
      expect(confirmed).toBe(true);
      const pending = yield* probe(next, before);
      expect(pending).toMatchObject({
        _tag: "Failure",
        failure: { phase: "verify-self" },
      });
      yield* refuse(
        executing,
        {
          ...confirm,
          actor: "user:prod",
          action: { ...observe.action, fresh: pending._tag === "Success" },
        },
        "stale",
      );
      const observed = yield* probe(next, next);
      expect(observed).toMatchObject({
        _tag: "Success",
        success: { version: next },
      });
      const serving = yield* accept(executing, {
        ...confirm,
        actor: "user:prod",
        action: {
          _tag: "Observe",
          fresh: confirmed,
          healthy: observed._tag === "Success",
        },
      });
      expect(serving).toEqual({
        _tag: "idle",
        generation: Generation.make(18),
        live: ReleaseId.make(update.manifest.moduleDigest),
      });

      // Gateway recovery uses a second protected switch with the original
      // approval and the deployment that must still be active.
      const recovery = {
        scope,
        operation: "gateway-rollback",
        generation: 18,
        plan: {
          id: plan.id,
          release: update.recoveryDigest,
          evidence: EvidenceId.make(
            sha(yield* encodeDeployment(promotion.active)),
          ),
        },
      };
      const reserved = yield* accept(serving, { ...request, ...recovery });
      const authorised = yield* accept(reserved, { ...approve, ...recovery });
      const attempt = (id: typeof Deployment.Type.id, history = promotion) => ({
        ...start,
        ...recovery,
        action: {
          ...start.action,
          fresh:
            checkSwitch(history.active, update.previous, next, id) &&
            observedSwitch(history, update.previous, next, promotion.message),
        },
      });
      for (const invalid of [
        attempt(previous),
        attempt(active, {
          ...promotion,
          message: "Laranja promote " + sha("different plan"),
        }),
      ]) {
        expect(invalid.action.fresh).toBe(false);
        yield* refuse(authorised, invalid, "stale");
      }
      yield* refuse(
        authorised,
        {
          ...attempt(active),
          plan: { ...recovery.plan, release: update.manifest.moduleDigest },
        },
        "drift",
      );
      const recovering = yield* accept(authorised, attempt(active));
      yield* refuse(recovering, confirm, "stale");
      const rollback = {
        active: deployment(restored, before),
        parent: promotion.active,
        message: "Laranja rollback " + plan.id,
      };
      const expectedMarker = "Laranja rollback " + (yield* approvalOf(update));
      const matchesRecovery = (message: string) =>
        observedSwitch(
          { ...rollback, message },
          promotion.active,
          before,
          expectedMarker,
        );
      const wrongMarker = matchesRecovery(
        "Laranja rollback " + sha("another plan"),
      );
      expect(wrongMarker).toBe(false);
      yield* refuse(
        recovering,
        {
          ...observe,
          ...recovery,
          generation: 19,
          action: { ...observe.action, fresh: wrongMarker },
        },
        "stale",
      );
      const rolledBack = matchesRecovery(rollback.message);
      expect(rolledBack).toBe(true);
      const restoredProbe = yield* probe(before, before);
      expect(restoredProbe).toMatchObject({
        _tag: "Success",
        success: { version: before },
      });
      const recovered = yield* accept(recovering, {
        ...observe,
        ...recovery,
        generation: 19,
        actor: "user:prod",
        action: {
          _tag: "Observe",
          fresh: rolledBack,
          healthy: restoredProbe._tag === "Success",
        },
      });
      expect(recovered).toEqual({
        _tag: "idle",
        generation: Generation.make(19),
        live: ReleaseId.make(update.recoveryDigest),
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

const success = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  expect(response.headers.get("Cache-Control")).toBe("no-store");
  return yield* Effect.promise<unknown>(() => response.json());
});

const platform = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  fault?: "publish-on-selection" | "replace-on-selection",
) {
  const {
    request,
    promote,
    run,
    target,
    put,
    move,
    rules: initial,
    worker: gatewayHost,
    env,
  } = yield* selected(host, keys, production, []);
  const rules = {
    ...initial,
    policy: {
      ...initial.policy,
      members: [
        ...initial.policy.members,
        { principal: promoter, team: "ops" },
      ],
    },
    expiries: [
      ...initial.expiries,
      { principal: promoter, expires: initial.expiries[0]?.expires },
    ],
  };
  yield* put(production + "/rules", rules);
  const accessPolicy = yield* encode(rules.policy);
  const call = Effect.fnUntraced(function* (
    who: string,
    input: unknown,
    path: string = "/_platform",
  ) {
    return yield* host.request(production, yield* request(who, path, input));
  });
  const throughGateway = Effect.fnUntraced(function* (
    path: string,
    input: unknown,
    who: string = human,
  ) {
    const req = yield* request(who, path, input);
    return yield* Effect.promise(() =>
      gatewayHost.fetch(req, {
        ...env,
        ACCESS_POLICY: accessPolicy,
        ENVIRONMENT_SCOPE: production,
        ENVIRONMENTS: namespace(host),
      }),
    );
  });
  const site = yield* host.bucket;
  const proof = yield* Effect.promise(() =>
    site.get(evidencePath(promote.evidence)),
  );
  if (!proof) return yield* Effect.die("Missing gateway proof");
  const expected = yield* platformTarget(
    production,
    yield* Effect.promise(() => proof.text()),
  );
  const { update, promotion } = yield* stage;
  const head = expected.candidateHead;
  const now = yield* Clock.currentTimeMillis;
  const manifest = SelfManifest.make({ ...update.manifest, head });
  const plan = yield* Schema.decodeEffect(Update)({
    ...update,
    manifest,
    lease: { ...update.lease, head, expires: now + 1_800_000 },
  });
  const digest = yield* approvalOf(plan);
  const pair = {
    plan: yield* encode(plan),
    manifest: yield* encodeManifest(manifest),
  };
  const origin = "https://example.test";
  const pin = {
    target: expected,
    approval: digest,
    installation: { account: plan.account, worker: plan.worker, origin },
  };
  const gateway = {
    kind: "gateway",
    approval: digest,
    origin,
    scope: production,
  };
  const wrongOrigin = "https://other.test";
  const activation = {
    kind: "gateway",
    ...pair,
    live: plan.previous,
    observedAt: now,
  };
  const key = production + "/platform/";
  yield* put(key + "approval", pin);
  yield* put(key + "activation", activation);

  expect((yield* run(human, "Request")).status).toBe(200);
  expect((yield* run(reviewer, "Approve")).status).toBe(200);
  expect((yield* run(runner, "Start")).status).toBe(200);
  expect((yield* run(runner, "Deliver")).status).toBe(200);
  expect((yield* call(human, gateway)).status).toBe(409);
  const live = yield* Schema.decodeEffect(Target)({ ...target, generation: 1 });
  const observed = {
    target: live,
    observer,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  };
  yield* put(production + "/observation", observed);
  const receipt = yield* success(yield* run(observer, "Observe", live));

  if (fault) {
    expect((yield* call(human, gateway)).status).toBe(200);
    yield* put(production + "/approval-fault", fault);
    expect((yield* call(human, gateway)).status).toBe(409);
    return;
  }
  for (const who of [reviewer, runner, observer, agent])
    expect((yield* call(who, gateway)).status).toBe(403);
  expect((yield* call(human, { ...gateway, ...pair })).status).toBe(400);
  expect(
    (yield* call(human, { ...gateway, approval: sha("other plan") })).status,
  ).toBe(409);
  for (const mismatch of [{ origin: wrongOrigin }, { scope }]) {
    const crossed = { ...gateway, ...mismatch };
    expect((yield* call(human, crossed)).status).toBe(409);
    expect((yield* throughGateway("/p/platform", crossed)).status).toBe(409);
  }
  for (const who of [human, promoter]) {
    expect(yield* success(yield* call(who, gateway))).toEqual(gateway);
    expect(
      yield* success(yield* throughGateway("/p/platform", gateway, who)),
    ).toEqual(gateway);
  }
  for (const who of [reviewer, agent])
    expect((yield* throughGateway("/p/platform", gateway, who)).status).toBe(
      403,
    );
  expect(
    (yield* throughGateway("/p/platform", { ...gateway, ...pair })).status,
  ).toBe(400);
  for (const patch of [
    { observedAt: observed.observedAt + 1 },
    { healthy: false },
    { observer: runner },
    { observedAt: now - 31_000 },
  ]) {
    yield* put(production + "/observation", { ...observed, ...patch });
    expect((yield* call(human, gateway)).status).toBe(409);
  }
  // An Observe replay returns the original decision. Only the authenticated
  // observer can accept a newer measurement for the same target and outcome.
  const view = call(human, {}, "/_environment").pipe(
    Effect.flatMap(success),
    Effect.flatMap(Schema.decodeUnknownEffect(EnvironmentView)),
  );
  const refresh = { target: live, observedAt: yield* Clock.currentTimeMillis };
  const measure = (who: string, input: unknown = refresh) =>
    call(who, input, "/_observation");
  expect(refresh.observedAt).toBeGreaterThan(observed.observedAt);
  yield* put(production + "/observation", {
    ...observed,
    ...refresh,
    healthy: false,
  });
  expect((yield* measure(observer)).status).toBe(409);
  yield* put(production + "/observation", { ...observed, ...refresh });
  expect((yield* measure(human)).status).toBe(403);
  expect((yield* measure(observer, { ...refresh, healthy: true })).status).toBe(
    400,
  );
  expect(
    (yield* measure(observer, { ...refresh, observedAt: observed.observedAt }))
      .status,
  ).toBe(409);
  expect((yield* measure(observer, { ...refresh, target })).status).toBe(409);
  expect(yield* success(yield* run(observer, "Observe", live))).toEqual(
    receipt,
  );
  expect((yield* call(human, gateway)).status).toBe(409);
  const unsigned = yield* view;
  expect(unsigned.health).toBe("unknown");
  yield* Effect.promise(() => site.put("release", "{}"));
  expect((yield* measure(observer)).status).toBe(409);
  yield* Effect.promise(() => site.delete("release"));
  expect(yield* success(yield* measure(observer))).toEqual(refresh);
  expect(yield* success(yield* measure(observer))).toEqual(refresh);
  expect(yield* view).toMatchObject({
    health: "healthy",
    observedAt: refresh.observedAt,
    generation: 1,
    history: unsigned.history,
  });
  expect(yield* success(yield* call(human, gateway))).toEqual(gateway);
  yield* put(production + "/observation", observed);
  expect(
    (yield* measure(observer, {
      target: live,
      observedAt: observed.observedAt,
    })).status,
  ).toBe(409);
  expect((yield* view).health).toBe("unknown");
  expect((yield* call(human, gateway)).status).toBe(409);
  yield* put(production + "/observation", { ...observed, ...refresh });
  expect(yield* success(yield* run(observer, "Observe", live))).toEqual(
    receipt,
  );
  yield* put(key + "approval", {
    ...pin,
    installation: { ...pin.installation, worker: sha("other").slice(0, 32) },
  });
  expect((yield* call(human, gateway)).status).toBe(409);
  yield* put(key + "approval", pin);
  yield* put(key + "activation", { ...activation, plan: pair.plan + " " });
  expect((yield* call(human, gateway)).status).toBe(409);

  const offer = {
    id: UpdateId.make(sha("offer").slice(0, 32)),
    head,
    current: sha("old CLI"),
    candidate: manifest.cliDigest,
    expires: now + 900_000,
  };
  const paired = {
    ...pair,
    origin,
    promotion: {
      action: "promoted",
      approval: digest,
      deployment: active,
      version: next,
    },
    status: {
      ...promotion,
      worker: plan.worker,
      name: plan.name,
      message: "Laranja promote " + digest,
    },
    observation: {
      origin,
      observation: "gateway-version",
      version: next,
      consecutiveMatches: 5,
      minimumObservationMillis: 5000,
    },
    offer: { action: "stage", ...offer },
    observedAt: yield* Clock.currentTimeMillis,
  };
  const report = { ...offer, phase: "staged" };
  const requestRunner = { kind: "runner", id: offer.id, origin };
  yield* put(key + "activation", { kind: "runner", ...paired });
  expect((yield* call(human, requestRunner)).status).toBe(409);
  expect((yield* call(human, { ...requestRunner, report })).status).toBe(400);
  const mismatched = yield* encode({
    ...report,
    candidate: sha("unapproved CLI"),
  });
  yield* Effect.promise(() => site.put("runner/update-v1", mismatched));
  expect((yield* call(human, requestRunner)).status).toBe(409);
  const stored = yield* encode(report);
  yield* Effect.promise(() => site.put("runner/update-v1", stored));
  expect(
    (yield* call(human, {
      ...requestRunner,
      id: sha("another offer").slice(0, 32),
    })).status,
  ).toBe(409);
  expect(
    (yield* call(human, { ...requestRunner, origin: wrongOrigin })).status,
  ).toBe(409);
  for (const who of [human, promoter])
    expect(yield* success(yield* call(who, requestRunner))).toEqual(
      requestRunner,
    );

  const runnerRequest = { action: "request", id: offer.id };
  expect(
    (yield* throughGateway("/p/runner", runnerRequest, promoter)).status,
  ).toBe(200);
  // Only the Admin who requested the update can repeat that request.
  expect((yield* call(human, requestRunner)).status).toBe(403);
  expect(yield* success(yield* call(promoter, requestRunner))).toEqual(
    requestRunner,
  );
  yield* Effect.promise(() => site.put("runner/update-v1", stored));
  const data = { ...paired, target: expected, report };
  yield* put(key + "evidence", data);
  const read = Effect.gen(function* () {
    const view = yield* success(yield* call(human, {}, "/_environment"));
    const { platform } = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        platform: Schema.optionalKey(PlatformRelease),
      }),
    )(view);
    const raw = yield* encode(view);
    for (const privateValue of [
      plan.lease.nonce,
      plan.worker,
      plan.account,
      "probe-id",
      offer.current,
    ])
      expect(raw).not.toContain(privateValue);
    return platform;
  });
  expect(yield* read).toMatchObject({
    approval: digest,
    target: expected,
    gateway: { phase: "observed", version: next },
    runner: { phase: "unknown", id: offer.id },
  });
  const activated = { ...report, phase: "activated", requestedBy: human };
  const activeRunner = yield* encode(activated);
  yield* Effect.promise(() => site.put("runner/update-v1", activeRunner));
  expect(yield* read).toBeUndefined();
  yield* put(key + "evidence", { ...data, report: activated });
  expect((yield* read)?.runner).toEqual({
    id: offer.id,
    phase: "activated",
    digest: offer.candidate,
  });
  expect((yield* call(human, requestRunner)).status).toBe(409);
  yield* Effect.promise(() => site.put("runner/update-v1", stored));
  yield* put(key + "evidence", { ...data, observedAt: now - 120_000 });
  expect(yield* read).toBeUndefined();
  yield* put(key + "evidence", data);
  expect((yield* move).selection?.current).toBe(false);
  expect((yield* call(human, requestRunner)).status).toBe(409);
  expect(yield* read).toBeUndefined();
  expect((yield* throughGateway("/p/runner", runnerRequest)).status).toBe(409);
  yield* put(key + "activation", activation);
  expect((yield* call(human, gateway)).status).toBe(409);
  expect((yield* throughGateway("/p/platform", gateway)).status).toBe(409);
  yield* host.restart;
  expect(yield* view).toMatchObject({
    health: "healthy",
    observedAt: refresh.observedAt,
    generation: 1,
    history: unsigned.history,
  });
  expect(yield* success(yield* run(observer, "Observe", live))).toEqual(
    receipt,
  );

  const control = yield* host.control;
  const replacement = "service:peer-observer.access";
  const updated = yield* encode({
    ...rules,
    observer: replacement,
    expiries: [
      ...rules.expiries,
      { principal: replacement, expires: now + 600_000 },
    ],
  });
  const observedAt = yield* Clock.currentTimeMillis;
  const reportBytes = yield* encode({
    ...observed,
    observer: replacement,
    observedAt,
  });
  yield* Effect.promise(() => control.put(production + "/rules", updated));
  yield* Effect.promise(() =>
    control.put(production + "/observation", reportBytes),
  );
  expect((yield* measure(observer, { target: live, observedAt })).status).toBe(
    403,
  );
  expect(
    (yield* measure(replacement, { target: live, observedAt })).status,
  ).toBe(409);
  expect((yield* view).health).toBe("unknown");

  // A service acts only for the project its policy names and never as a
  // nominated delegate. The moved selection refuses an accepted caller with
  // 409, so 403 can only come from the identity check.
  const { changeScope, ...unbound } = rules.policy;
  const elsewhere = { ...changeScope, projectId: "other" };
  const nominated = {
    id: "nominated",
    delegator: human,
    agent: promoter,
    team: "ops",
    operation: live.operation,
    generation: live.generation,
    plan: live.plan,
    expires: now + 600_000,
  };
  for (const [patch, person, service] of [
    [{}, 409, 409],
    [{ policy: unbound }, 409, 403],
    [{ policy: { ...unbound, changeScope: elsewhere } }, 403, 403],
    [{ revoked: [promoter] }, 409, 403],
    [{ delegations: [nominated] }, 409, 403],
  ] as const) {
    const changed = yield* encode({ ...rules, ...patch });
    yield* Effect.promise(() => control.put(production + "/rules", changed));
    expect((yield* call(human, gateway)).status).toBe(person);
    expect((yield* call(promoter, gateway)).status).toBe(service);
  }
});

test(
  "signed preflight binds the current observed selection and projects only verified platform evidence",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime((host) => platform(host, keys), keys.jwks);
      }),
    ),
  30_000,
);

test.each(["publish-on-selection", "replace-on-selection"] as const)(
  "signed platform preflight checks ownership and policy after the final selection (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) => platform(host, keys, fault),
          keys.jwks,
          "approval",
        );
      }),
    ),
  30_000,
);
