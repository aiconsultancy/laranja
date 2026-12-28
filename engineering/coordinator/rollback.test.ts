import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import gateway from "../../src/hosts/gateway.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance, manifestKey, matchesDesired, pointerKey } from "./desired.ts";
import { identities } from "./identity-fixture.ts";
import { HistoryRow } from "./journal.ts";
import { probeWindow } from "./observation-fixture.ts";
import { activeCandidateKey } from "./proof.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import { namespace } from "./selected-fixture.ts";
import {
  access,
  agent,
  human,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const result = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  return yield* Effect.promise<unknown>(() => response.json());
});

const scenarios = [
  "restored",
  "failed promotion",
  "lost reply",
  "lost pointer reply",
  "provider drift",
  "replacement operator",
  "replacement operator loses reply",
] as const;
const rehearse = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  scenario: (typeof scenarios)[number],
) {
  const replacement =
    scenario === "replacement operator" ||
    scenario === "replacement operator loses reply";
  const lost =
    scenario === "lost reply" ||
    scenario === "replacement operator loses reply";
  const observe = Effect.fnUntraced(function* (
    client: Effect.Success<ReturnType<typeof access>>,
    target: typeof Target.Type,
  ) {
    yield* client.put(scope + "/observation", {
      target,
      healthy: true,
      observer,
      observedAt: yield* Clock.currentTimeMillis,
    });
    const receipt = yield* result(
      yield* client.post(observer, { action: "Observe", target }),
    );
    expect(receipt).toMatchObject({
      result: "verified",
      generation: target.generation,
    });
  });
  const promote = Effect.fnUntraced(function* (base: number) {
    const client = yield* access(
      host,
      keys,
      Generation.make(base),
      Target.fields.operation.make("promotion-" + base),
    );
    yield* client.approve;
    yield* client.accepted(runner, "Start", "executing");
    const live = yield* Schema.decodeEffect(Target)({
      ...client.target,
      generation: base + 1,
    });
    if (lost) expect(yield* client.status(runner, "Deliver")).toBe(503);
    expect(yield* result(yield* client.run(runner, "Deliver"))).toEqual(live);

    return { client, live };
  });
  const first = yield* promote(0);
  yield* observe(first.client, first.live);
  const { client, live } = yield* promote(1);
  if (scenario !== "failed promotion") yield* observe(client, live);
  const { post, configure, rules } = client;
  const retained = first.live.plan;
  if (!retained.evidence) return yield* Effect.die("Missing retained proof");
  const rollback = yield* Schema.decodeEffect(Target)({
    scope,
    operation: "restore",
    generation: 2,
    plan: { ...retained, id: retained.evidence },
  });
  const restored = yield* Schema.decodeEffect(Target)({
    ...rollback,
    generation: 3,
  });
  const run = (
    who: string,
    action: string,
    target: typeof Target.Encoded = rollback,
  ) => post(who, { action, target });
  const start = run(human, "Rollback");
  const deliver = run(human, "Deliver");
  const status = Effect.gen(function* () {
    const provider = yield* host.provider;
    const response = yield* Effect.promise(() =>
      provider.get(provider.idFromName(scope)).fetch("https://provider.test/"),
    );
    return yield* Effect.promise<unknown>(() => response.json());
  });

  // Independent recovery uses the immutable gateway archive. No live preview,
  // current Change, nomination or previous publisher credentials are needed.
  const store = yield* host.bucket;
  const control = yield* host.control;
  yield* Effect.promise(() => control.delete(activeCandidateKey(scope)));
  const evidence = "verified/" + retained.evidence;
  const assets = "assets/" + retained.release;
  const bundle = yield* json({
    html: Buffer.from(first.client.html).toString("base64"),
    css: null,
  });
  const put = (key: string, body: string) =>
    Effect.promise(() => store.put(key, body));
  const archive = Effect.gen(function* () {
    yield* put(evidence, first.client.bytes);
    yield* put(assets, bundle);
  });
  yield* archive;
  if (scenario === "failed promotion") {
    expect((yield* start).status).toBe(409);
    const page = new TextEncoder().encode("unexpected release");
    expect(yield* Effect.flip(probeWindow(live, () => page, 15))).toMatchObject(
      { phase: "release" },
    );
    const report = yield* probeWindow(
      live,
      () => page,
      15,
      "--confirm-mismatch",
      bundleDigest(page, null),
    );
    expect(report).toMatchObject({ target: live, observer, healthy: false });
    yield* client.put(scope + "/observation", report);
    expect((yield* run(human, "Observe", live)).status).toBe(403);
    expect(yield* result(yield* run(observer, "Observe", live))).toMatchObject({
      result: "failed",
      actor: observer,
      generation: 2,
    });
    yield* host.restart;
    expect((yield* run(observer, "Rollback")).status).toBe(403);
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
  }
  if (scenario === "restored") {
    for (const who of [agent, reviewer, runner, observer])
      expect((yield* run(who, "Rollback")).status).toBe(403);
    yield* configure({
      ...rules,
      policy: {
        ...rules.policy,
        members: [...rules.policy.members, { principal: agent, team: "ops" }],
      },
    });
    expect((yield* run(agent, "Rollback")).status).toBe(403);
    yield* configure({ ...rules, revoked: [human] });
    expect((yield* start).status).toBe(403);
    yield* configure(rules);
    for (const input of [
      { ...rollback, generation: 1 },
      { ...rollback, operation: live.operation },
      { ...rollback, plan: retained },
      { ...rollback, plan: { ...rollback.plan, release: live.plan.release } },
    ])
      expect((yield* run(human, "Rollback", input)).status).toBe(409);
    yield* put(evidence, client.bytes);
    expect((yield* start).status).toBe(409);
    yield* archive;
    yield* Effect.promise(() => store.delete(assets));
    expect((yield* start).status).toBe(409);
    yield* archive;
    yield* put(pointerKey(scope), yield* json(first.live));
    expect((yield* start).status).toBe(409);
    yield* put(pointerKey(scope), yield* json(live));
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
  }
  const receipt = yield* result(yield* start);
  expect(receipt).toEqual({
    result: "executing",
    actor: human,
    delegator: null,
    generation: 3,
    operation: rollback.operation,
  });
  expect((yield* run(observer, "Observe", restored)).status).toBe(409);
  expect((yield* run(runner, "Deliver")).status).toBe(403);
  if (replacement) {
    const successor = "user:recovery";
    const other = "user:other-admin";
    const expires = (yield* Clock.currentTimeMillis) + 600_000;
    const admins = {
      ...rules,
      policy: {
        ...rules.policy,
        members: [
          ...rules.policy.members,
          ...[successor, other, agent].map((principal) => ({
            principal,
            team: "ops",
          })),
        ],
      },
      expiries: [
        ...rules.expiries,
        ...[successor, other].map((principal) => ({ principal, expires })),
      ],
    };
    const revoked = { ...admins, revoked: [human] };
    const nominated = {
      ...revoked,
      rollbackRecovery: { target: restored, successor, expires },
    };
    const recover = client.recovery(successor, "ResumeRollback", restored);
    yield* configure({ ...nominated, revoked: [] });
    expect((yield* recover).status).toBe(403);
    yield* configure(revoked);
    expect((yield* deliver).status).toBe(403);
    expect((yield* run(successor, "Deliver")).status).toBe(409);
    expect((yield* recover).status).toBe(403);
    yield* configure(nominated);
    expect(
      (yield* client.recovery(other, "ResumeRollback", restored)).status,
    ).toBe(403);
    expect(
      (yield* client.recovery(agent, "ResumeRollback", restored)).status,
    ).toBe(403);
    expect(
      (yield* client.recovery(successor, "ResumeRollback", rollback)).status,
    ).toBe(403);
    for (const nomination of [
      { ...nominated.rollbackRecovery, expires: 1 },
      {
        ...nominated.rollbackRecovery,
        target: { ...restored, plan: live.plan },
      },
      {
        ...nominated.rollbackRecovery,
        target: { ...restored, operation: "other" },
      },
    ]) {
      yield* configure({ ...nominated, rollbackRecovery: nomination });
      expect((yield* recover).status).toBe(403);
    }
    yield* configure({
      ...nominated,
      rollbackRecovery: { target: rollback, successor, expires },
    });
    expect(
      (yield* client.recovery(successor, "ResumeRollback", rollback)).status,
    ).toBe(409);
    yield* configure(nominated);
    yield* put(evidence, client.bytes);
    expect((yield* recover).status).toBe(409);
    expect(yield* matchesDesired(store, live)).toBe(true);
    expect(
      yield* Effect.promise(() => store.head(manifestKey(restored))),
    ).toBeNull();
    yield* archive;
    if (!lost) {
      // The former executor lost its reply after advancing desired, before
      // recording dispatch intent. A successor can continue the same target.
      expect(yield* advance(store, live, restored, false, Effect.void)).toBe(
        "ready",
      );
    }
    yield* host.restart;
    const reply = yield* recover;
    const attribution = { original: human, operator: successor };
    if (lost) {
      expect(reply.status).toBe(503);
      yield* host.restart;
      expect((yield* recover).status).toBe(409);
      expect((yield* run(observer, "Observe", restored)).status).toBe(409);
      expect(
        yield* result(yield* client.recovery(successor, "Reconcile", restored)),
      ).toMatchObject({
        result: "awaiting-observation",
        target: restored,
        recovery: attribution,
      });
    } else {
      const completed = yield* result(reply);
      expect(completed).toMatchObject({
        result: "awaiting-observation",
        target: restored,
        recovery: attribution,
      });
      yield* host.restart;
      expect(yield* result(yield* recover)).toEqual(completed);
    }
    expect((yield* run(successor, "Observe", restored)).status).toBe(403);
    yield* configure({
      ...nominated,
      rollbackRecovery: { target: restored, successor: other, expires },
    });
    expect(
      (yield* client.recovery(other, "ResumeRollback", restored)).status,
    ).toBe(409);
    yield* configure(admins);
    expect((yield* deliver).status).toBe(409);
    yield* observe(client, restored);
    expect(yield* result(yield* start)).toEqual(receipt);
    const rows = yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRow))(
      yield* result(yield* client.recovery(successor, "Rebuild", restored)),
    );
    expect(rows.slice(-2)).toMatchObject([
      { result: "executing", actor: human },
      { result: "verified", actor: observer },
    ]);
    expect(yield* status).toEqual({
      attempts: 3,
      switches: 3,
      target: restored,
    });
    return;
  }
  if (scenario === "provider drift") {
    const provider = yield* host.provider;
    const replacement = { ...restored, operation: "other" };
    const body = yield* json({ previous: live, target: replacement });
    const response = yield* Effect.promise(() =>
      provider
        .get(provider.idFromName(scope))
        .fetch("https://provider.test/", { method: "POST", body }),
    );
    expect(response.status).toBe(200);
    expect((yield* deliver).status).toBe(409);
    expect(yield* matchesDesired(store, live)).toBe(true);
    expect(
      yield* Effect.promise(() => store.head(manifestKey(restored))),
    ).toBeNull();
    return;
  }
  if (scenario === "restored") {
    yield* configure({ ...rules, revoked: [human] });
    expect((yield* deliver).status).toBe(403);
    yield* configure(rules);
    yield* put(
      assets,
      yield* json({
        html: Buffer.from(client.html).toString("base64"),
        css: null,
      }),
    );
    expect((yield* deliver).status).toBe(409);
    expect(yield* matchesDesired(store, live)).toBe(true);
    expect(
      yield* Effect.promise(() => store.head(manifestKey(restored))),
    ).toBeNull();
    yield* archive;
  }
  if (scenario === "lost pointer reply") {
    // Reconstruct a crash after the conditional R2 write and before dispatch.
    expect(yield* advance(store, live, restored, false, Effect.void)).toBe(
      "ready",
    );
    yield* host.restart;
    yield* configure({ ...rules, revoked: [human] });
    expect((yield* deliver).status).toBe(403);
    yield* configure(rules);
    const reopened = yield* host.bucket;
    yield* Effect.promise(() => reopened.delete(evidence));
    expect((yield* deliver).status).toBe(409);
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
    yield* Effect.promise(() => reopened.put(evidence, first.client.bytes));
  }
  if (lost) {
    expect((yield* deliver).status).toBe(503);
    yield* host.restart;
    expect((yield* run(observer, "Observe", restored)).status).toBe(409);
    const successor = "user:recovery";
    const expires = (yield* Clock.currentTimeMillis) + 600_000;
    yield* configure({
      ...rules,
      policy: {
        ...rules.policy,
        members: [
          ...rules.policy.members,
          { principal: successor, team: "ops" },
        ],
      },
      expiries: [...rules.expiries, { principal: successor, expires }],
      revoked: [human],
      rollbackRecovery: { target: restored, successor, expires },
    });
    expect(
      (yield* client.recovery(successor, "ResumeRollback", restored)).status,
    ).toBe(409);
    expect(yield* status).toEqual({
      attempts: 3,
      switches: 3,
      target: restored,
    });
    yield* configure(rules);
  }
  expect(yield* result(yield* deliver)).toEqual(restored);
  expect(yield* result(yield* deliver)).toEqual(restored);
  expect(yield* status).toEqual({ attempts: 3, switches: 3, target: restored });
  expect(yield* matchesDesired(yield* host.bucket, restored)).toBe(true);
  expect((yield* client.recovery(human, "Reconcile", restored)).status).toBe(
    200,
  );
  const bindings = {
    ACCESS_POLICY: yield* json({
      ...rules.policy,
      changeScope: { organizationId: "example", projectId: "app" },
    }),
    ENVIRONMENT_SCOPE: scope,
    ENVIRONMENTS: namespace(host),
  };
  const restoredPage = Effect.gen(function* () {
    const STORE = yield* host.bucket;
    const get = (path: string) =>
      Effect.promise(() =>
        gateway.fetch(new Request("https://example.test" + path), {
          ...bindings,
          STORE,
        }),
      );
    const page = yield* get("/");
    const css = yield* get("/styles.css");
    expect(page.status).toBe(200);
    expect(css.status).toBe(404);
    for (const response of [page, css])
      expect(response.headers.get("X-Laranja-Generation")).toBe("3");
    const bytes = new Uint8Array(
      yield* Effect.promise(() => page.arrayBuffer()),
    );
    expect(bytes).toEqual(first.client.html);
    return bytes;
  });
  const retainedBytes = yield* restoredPage;
  if (scenario === "failed promotion") {
    const verified = yield* probeWindow(restored, () => retainedBytes, 4);
    yield* client.put(scope + "/observation", verified);
    expect(
      yield* result(yield* run(observer, "Observe", restored)),
    ).toMatchObject({
      result: "verified",
      generation: 3,
      actor: observer,
    });
    yield* host.restart;
    expect(yield* matchesDesired(yield* host.bucket, restored)).toBe(true);
    const bucket = yield* host.bucket;
    const proof = yield* Effect.promise(() => bucket.get(evidence));
    expect(
      yield* Effect.promise(() => proof?.text() ?? Promise.resolve(null)),
    ).toBe(first.client.bytes);
    const bytes = yield* restoredPage;
    expect(yield* probeWindow(restored, () => bytes, 4)).toMatchObject({
      target: restored,
      observer,
      healthy: true,
    });
  } else yield* observe(client, restored);
  expect(yield* result(yield* start)).toEqual(receipt);
  expect((yield* deliver).status).toBe(409);
  expect(
    (yield* run(human, "Rollback", { ...restored, operation: "again" })).status,
  ).toBe(409);
  const rows = yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRow))(
    yield* result(yield* client.recovery(human, "Rebuild", restored)),
  );
  expect(rows.slice(-3).map((row) => row.result)).toEqual([
    scenario === "failed promotion" ? "failed" : "verified",
    "executing",
    "verified",
  ]);
  expect(rows.at(-1)?.plan).toEqual(restored.plan);
  expect(yield* status).toEqual({ attempts: 3, switches: 3, target: restored });
});

test.each(scenarios)(
  "direct signed rollback reuses the release journal and delivery (%s)",
  (scenario) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) => rehearse(host, keys, scenario),
          keys.jwks,
          undefined,
          scenario === "lost reply" ||
            scenario === "replacement operator loses reply"
            ? "lose-provider-reply"
            : undefined,
        );
      }),
    ),
  30000,
);
