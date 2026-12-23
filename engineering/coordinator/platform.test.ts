import { expect, test } from "bun:test";

import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { image, sha } from "../../src/hosts/build.ts";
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
import { Environment, Generation, ReleaseId } from "./environment.ts";
import { approve, observe, request, start } from "./fixture.ts";
import { accept, refuse } from "./prediction.ts";

const scope = "example/gateway/production";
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
const approvalOf = Effect.fnUntraced(function* (update: typeof Update.Type) {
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
