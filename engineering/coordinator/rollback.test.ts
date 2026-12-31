import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import gateway from "../../src/hosts/gateway.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance, manifestKey, matchesDesired, pointerKey } from "./desired.ts";
import { Environment } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import {
  HistoryRow,
  JournalEntry,
  RollbackRecoveryReceipt,
  rollbackRecoveryKey,
  reconcileKey,
  RecoveryReceipt,
} from "./journal.ts";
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

const encodeTarget = Schema.encodeEffect(Schema.fromJsonString(Target));
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const result = Effect.fnUntraced(function* (response: Response) {
  expect(response.status).toBe(200);
  return yield* Effect.promise<unknown>(() => response.json());
});

const scenarios = [
  "restored",
  "occupied manifest",
  "failed promotion",
  "lost reply",
  "lost pointer reply",
  "stalled dispatch",
  "provider drift",
  "late pilot",
  "replacement operator",
  "replacement operator loses reply",
  "replacement operator expires",
  "rewind before dispatch",
  "refresh after claim",
  "rewind after dispatch",
] as const;
const rehearse = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  scenario: (typeof scenarios)[number],
) {
  const late = scenario === "replacement operator expires";
  const rewind = scenario.startsWith("rewind");
  const refresh = scenario === "refresh after claim";
  const replacement =
    refresh ||
    rewind ||
    late ||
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
  const inspect = host
    .request(scope, new Request("https://coordinator.test/"))
    .pipe(Effect.flatMap(result));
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
  const hosted = {
    ...rules,
    policy: {
      ...rules.policy,
      changeScope: { organizationId: "example", projectId: "app" },
    },
  };
  const act = (body: unknown) =>
    post(human, body, scope, undefined, "/_environment");
  const environment = Effect.gen(function* () {
    return yield* Schema.decodeUnknownEffect(EnvironmentView)(
      yield* result(yield* act({})),
    );
  });
  if (scenario === "occupied manifest") {
    yield* configure(hosted);
    const offered = (yield* environment).actions.find(
      ({ action }) => action === "Rollback",
    );
    if (!offered) return yield* Effect.die("Missing Rollback");
    const before = yield* inspect;
    const manifest = manifestKey(restored);
    yield* client.put(scope + "/approval-fault", "occupy-during-proof");
    const interrupted = yield* environment;
    expect(interrupted.actions).toEqual([]);
    expect(interrupted.blockers.join(" ")).toContain("manifest");
    expect(yield* inspect).toEqual(before);
    yield* put(manifest, yield* json({ ...restored, operation: "other" }));
    const blocked = yield* environment;
    const refused = yield* start;
    yield* host.restart;
    expect({ actions: blocked.actions, status: refused.status }).toEqual({
      actions: [],
      status: 409,
    });
    expect(blocked.blockers.join(" ")).toContain("manifest");
    expect(yield* inspect).toEqual(before);
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
    const exact = Target.make({
      ...restored,
      operation: Target.fields.operation.make(offered.operation),
    });
    const restarted = yield* host.bucket;
    const bytes = yield* encodeTarget(exact);
    yield* Effect.promise(() => restarted.put(manifest, bytes));
    expect((yield* environment).actions).toEqual([offered]);
    expect((yield* start).status).toBe(409);
    expect((yield* act(offered)).status).toBe(200);
    const target = { ...rollback, operation: exact.operation };
    const accepted = yield* inspect;
    expect((yield* environment).actions.map(({ action }) => action)).toEqual([
      "Deliver",
    ]);
    yield* client.put(scope + "/approval-fault", "occupy-during-proof");
    const occupied = yield* environment;
    expect(occupied.actions).toEqual([]);
    expect(occupied.blockers.join(" ")).toContain("manifest");
    expect((yield* run(human, "Deliver", target)).status).toBe(409);
    expect(yield* inspect).toEqual(accepted);
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
    yield* Effect.promise(() => restarted.put(manifest, bytes));
    yield* client.put(scope + "/approval-fault", "occupy-during-proof");
    expect((yield* run(human, "Deliver", target)).status).toBe(409);
    expect(yield* matchesDesired(restarted, live)).toBe(true);
    expect(yield* inspect).toEqual(accepted);
    yield* Effect.promise(() => restarted.put(manifest, bytes));
    expect((yield* run(human, "Deliver", target)).status).toBe(200);
    yield* observe(client, exact);
    expect(yield* status).toEqual({ attempts: 3, switches: 3, target: exact });
    return;
  }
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
      delegations: rules.delegations.map((row) => ({
        ...row,
        operation: rollback.operation,
      })),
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
  if (scenario === "late pilot") {
    const before = yield* inspect;
    yield* client.put(scope + "/approval-fault", "publish-pilot");
    const refused = yield* start;
    expect(yield* Effect.promise(() => store.head("release"))).not.toBeNull();
    expect(yield* inspect).toEqual(before);
    expect(refused.status).toBe(409);
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
    yield* Effect.promise(() => store.delete("release"));
    yield* client.put(scope + "/approval-fault", "occupy-during-proof");
    expect((yield* start).status).toBe(409);
    expect(yield* inspect).toEqual(before);
    expect(
      yield* Effect.promise(() => store.head(manifestKey(restored))),
    ).not.toBeNull();
    yield* Effect.promise(() => store.delete(manifestKey(restored)));
    yield* client.put(scope + "/approval-fault", "replace-on-writer");
    expect((yield* start).status).toBe(403);
    expect(yield* inspect).toEqual(before);
    yield* client.put(scope + "/fixture-time", {
      phase: "commit",
      at: client.active.receipt.expires,
    });
    expect((yield* start).status).toBe(403);
    expect(yield* inspect).toEqual(before);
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
    if (late) {
      // A legacy reservation can predate the next-manifest check.
      const before = yield* inspect;
      yield* put(
        manifestKey(restored),
        yield* json({ ...restored, operation: "other" }),
      );
      expect((yield* recover).status).toBe(409);
      expect(yield* inspect).toEqual(before);
      yield* Effect.promise(() => store.delete(manifestKey(restored)));
      yield* client.put(scope + "/approval-fault", "occupy-during-proof");
      expect((yield* recover).status).toBe(409);
      expect(yield* inspect).toEqual(before);
      expect(
        yield* Effect.promise(() => store.head(manifestKey(restored))),
      ).not.toBeNull();
      yield* Effect.promise(() => store.delete(manifestKey(restored)));
    }
    if (!lost && !refresh) {
      // The former executor lost its reply after advancing desired, before
      // recording dispatch intent. A successor can continue the same target.
      expect(yield* advance(store, live, restored, false, Effect.void)).toBe(
        "ready",
      );
    }
    yield* host.restart;
    if (refresh) {
      const snapshot = inspect.pipe(
        Effect.flatMap(
          Schema.decodeUnknownEffect(
            Schema.Record(Schema.String, Schema.Unknown),
          ),
        ),
      );
      const load = Effect.fnUntraced(function* (rows: Record<string, unknown>) {
        expect(
          (yield* host.request(
            scope,
            new Request("https://coordinator.test/fixture-snapshot", {
              method: "PUT",
              body: yield* json(rows),
            }),
          )).status,
        ).toBe(200);
      });
      const original = yield* snapshot;
      const conflict = { ...original, [reconcileKey(restored)]: {} };
      yield* load(conflict);
      expect((yield* recover).status).toBe(409);
      yield* host.restart;
      expect(yield* snapshot).toEqual(conflict);
      yield* load(original);

      const at = (yield* Clock.currentTimeMillis) + 60_000;
      yield* client.put(scope + "/fixture-time", { phase: "commit", at });
      expect((yield* recover).status).toBe(403);
      yield* host.restart;
      const key = rollbackRecoveryKey(restored);
      expect(yield* inspect).toMatchObject({
        [key]: { recordedAt: at },
        applied: live,
      });
      const time = (at: number) =>
        client.put(scope + "/fixture-time", { phase: "command", at });
      const observedAt = at + 1;
      yield* client.put(scope + "/observation", {
        target: live,
        observer,
        observedAt,
        healthy: true,
      });
      yield* time(observedAt);
      expect(
        (yield* post(
          observer,
          { target: live, observedAt },
          scope,
          undefined,
          "/_observation",
        )).status,
      ).toBe(200);
      yield* host.restart;
      yield* client.put(scope + "/approval-fault", "replace-after-provider");
      yield* time(at + 2);
      expect((yield* recover).status).toBe(403);
      yield* host.restart;
      expect(yield* inspect).toMatchObject({
        [key]: { recordedAt: at },
        applied: live,
        pending: restored,
      });
      const pending = yield* snapshot;
      const active = yield* Schema.decodeUnknownEffect(
        Environment.definition.state,
      )(pending["state"]);
      const observedKey = "Observe:" + live.operation;
      const observation = yield* Schema.decodeUnknownEffect(JournalEntry)(
        pending[observedKey],
      );
      const reordered = {
        ...pending,
        [observedKey]: {
          ...observation,
          authority: { ...observation.authority, policyVersion: "intervening" },
        },
      };
      yield* load(reordered);
      yield* time(at + 3);
      expect(
        (yield* client.recovery(successor, "Reconcile", restored)).status,
      ).toBe(409);
      expect(yield* snapshot).toEqual(reordered);
      const wrongLive = {
        ...pending,
        state: { ...active, live: "d".repeat(64) },
      };
      yield* load(wrongLive);
      yield* time(at + 3);
      expect(
        (yield* client.recovery(successor, "Reconcile", restored)).status,
      ).toBe(409);
      expect(yield* snapshot).toEqual(wrongLive);
      yield* load({ ...pending, ["Start:" + live.operation]: undefined });
      yield* host.restart;
      yield* time(at + 3);
      expect(
        (yield* client.recovery(successor, "Reconcile", restored)).status,
      ).toBe(409);
      expect((yield* snapshot)["pending"]).toEqual(restored);

      for (const applied of [null, live, { ...live, generation: 1 }]) {
        yield* time(at + 3);
        yield* load({ ...pending, applied, appliedAt: undefined });
        expect(
          (yield* client.recovery(successor, "Reconcile", restored)).status,
        ).toBe(409);
        expect((yield* snapshot)["pending"]).toEqual(restored);
      }
      yield* time(at + 3);
      yield* load(pending);
      expect(
        (yield* client.recovery(successor, "Reconcile", restored)).status,
      ).toBe(200);
      expect(yield* inspect).toMatchObject({
        applied: restored,
        appliedAt: at + 3,
        [key]: { recordedAt: at },
      });
      const settled = yield* snapshot;
      const claim = yield* Schema.decodeUnknownEffect(RollbackRecoveryReceipt)(
        settled[key],
      );
      const early = { ...settled, [key]: { ...claim, recordedAt: 1 } };
      yield* load(early);
      yield* time(at + 4);
      expect((yield* recover).status).toBe(409);
      yield* time(at + 4);
      expect(
        (yield* client.recovery(successor, "Reconcile", restored)).status,
      ).toBe(409);
      expect(yield* snapshot).toEqual(early);
      const record = reconcileKey(restored);
      const ack = yield* Schema.decodeUnknownEffect(RecoveryReceipt)(
        settled[record],
      );
      for (const invalid of [
        { ...ack, acknowledgedAt: at + 2 },
        { ...ack, target: live },
      ]) {
        yield* time(at + 4);
        yield* load({ ...settled, [record]: invalid });
        expect((yield* recover).status).toBe(409);
      }
      yield* time(at + 4);
      yield* load(settled);
      expect((yield* recover).status).toBe(200);
      expect(yield* status).toEqual({
        attempts: 3,
        switches: 3,
        target: restored,
      });
      return;
    }
    if (rewind) {
      const dispatched = scenario === "rewind after dispatch";
      const at = (yield* Clock.currentTimeMillis) + 60_000;
      const time = (at: number) =>
        client.put(scope + "/fixture-time", { phase: "command", at });
      if (dispatched) {
        yield* client.put(scope + "/approval-fault", "replace-after-provider");
        yield* time(at);
      } else {
        // The claim commits, then the next pre-dispatch check sees a rewind.
        yield* client.put(scope + "/fixture-time", { phase: "commit", at });
      }
      expect((yield* recover).status).toBe(403);
      yield* host.restart;
      const before = yield* inspect;
      expect(before).toMatchObject({
        [rollbackRecoveryKey(restored)]: { recordedAt: at },
        applied: live,
        ...(dispatched ? { pending: restored } : {}),
      });
      const resume = dispatched
        ? client.recovery(successor, "Reconcile", restored)
        : recover;
      yield* time(at - 1);
      expect((yield* resume).status).toBe(409);
      yield* host.restart;
      expect(yield* inspect).toEqual(before);
      expect(yield* status).toEqual(
        dispatched
          ? { attempts: 3, switches: 3, target: restored }
          : { attempts: 2, switches: 2, target: live },
      );
      yield* time(at);
      expect((yield* resume).status).toBe(200);
      expect(yield* inspect).toMatchObject({
        applied: restored,
        appliedAt: at,
      });
      expect(yield* status).toEqual({
        attempts: 3,
        switches: 3,
        target: restored,
      });
      return;
    }
    if (late) {
      // Expiry at claim must leave a different successor eligible.
      const before = yield* inspect;
      const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60;
      const at = exp * 1000;
      for (const limit of ["session", "grant", "nomination"]) {
        yield* configure({
          ...revoked,
          expiries: revoked.expiries.map((row) =>
            limit === "grant" && row.principal === other
              ? { ...row, expires: at }
              : row,
          ),
          rollbackRecovery: {
            target: restored,
            successor: other,
            expires: limit === "nomination" ? at : expires,
          },
        });
        yield* client.put(scope + "/fixture-time", { phase: "commit", at });
        const request = new Request("https://coordinator.test/_recovery", {
          method: "POST",
          headers: {
            "Cf-Access-Jwt-Assertion": yield* keys.token(
              other,
              limit === "session" ? { exp } : {},
            ),
          },
          body: yield* json({ action: "ResumeRollback", target: restored }),
        });
        expect((yield* host.request(scope, request)).status).toBe(403);
        yield* host.restart;
        expect(yield* inspect).toEqual(before);
        expect(yield* status).toEqual({
          attempts: 2,
          switches: 2,
          target: live,
        });
      }
      yield* configure(nominated);
      // Desired already advanced. A claim can survive expiry during
      // predecessor replay, but the provider must still serve the old target.
      yield* client.put(scope + "/fixture-time", {
        phase: "second",
        at: expires,
      });
      expect((yield* recover).status).toBe(403);
      expect(yield* inspect).toMatchObject({
        [rollbackRecoveryKey(restored)]: { operator: successor },
        applied: live,
      });
      expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
      yield* client.put(scope + "/fixture-time", {
        phase: "pending",
        at: expires,
      });
    }
    const reply = yield* recover;
    const attribution = { original: human, operator: successor };
    if (lost || late) {
      expect(reply.status).toBe(late ? 403 : 503);
      yield* host.restart;
      if (late) {
        const pending = yield* inspect;
        expect(pending).toMatchObject({ applied: live, pending: restored });
        yield* client.put(scope + "/fixture-time", {
          phase: "second",
          at: expires,
        });
        expect(
          (yield* client.recovery(successor, "Reconcile", restored)).status,
        ).toBe(403);
        expect(yield* inspect).toEqual(pending);
      }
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
    yield* configure(hosted);
    expect((yield* act({})).status).toBe(503);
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
    yield* configure(hosted);
    yield* put(
      assets,
      yield* json({
        html: Buffer.from(client.html).toString("base64"),
        css: null,
      }),
    );
    expect((yield* environment).actions).toEqual([]);
    expect((yield* deliver).status).toBe(409);
    expect(yield* matchesDesired(store, live)).toBe(true);
    expect(
      yield* Effect.promise(() => store.head(manifestKey(restored))),
    ).toBeNull();
    yield* archive;
    const manifest = manifestKey(restored);
    yield* put(manifest, yield* json({ ...restored, operation: "other" }));
    const blocked = yield* environment;
    expect(blocked.actions).toEqual([]);
    expect(blocked.blockers.join(" ")).toContain("manifest");
    expect((yield* deliver).status).toBe(409);
    expect(yield* matchesDesired(store, live)).toBe(true);
    yield* put(manifest, yield* encodeTarget(restored));
    expect((yield* environment).actions.map(({ action }) => action)).toEqual([
      "Deliver",
    ]);
  }
  if (scenario === "stalled dispatch") {
    // The provider still serves the predecessor after pending was committed.
    expect(yield* advance(store, live, restored, false, Effect.void)).toBe(
      "ready",
    );
    const rows = yield* Schema.decodeUnknownEffect(
      Schema.Record(Schema.String, Schema.Unknown),
    )(yield* inspect);
    expect(
      (yield* host.request(
        scope,
        new Request("https://coordinator.test/fixture-snapshot", {
          method: "PUT",
          body: yield* json({ ...rows, pending: restored }),
        }),
      )).status,
    ).toBe(200);
    yield* host.restart;
    yield* configure(hosted);
    const reopened = yield* host.bucket;
    const intact = yield* environment;
    expect(intact.actions.map(({ action }) => action)).toEqual(["Deliver"]);
    const bytes = yield* encodeTarget(restored);
    for (const key of [manifestKey(restored), pointerKey(scope)]) {
      yield* Effect.promise(() => reopened.delete(key));
      const damaged = yield* environment;
      expect(damaged.actions).toEqual([]);
      expect(damaged.history).toEqual(intact.history);
      expect(damaged.blockers.join(" ")).toContain("desired");
      expect((yield* deliver).status).toBe(409);
      expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
      yield* Effect.promise(() => reopened.put(key, bytes));
    }
    yield* client.put(scope + "/approval-fault", "occupy-during-proof");
    expect((yield* deliver).status).toBe(409);
    expect(yield* matchesDesired(reopened, restored)).toBe(false);
    expect(yield* inspect).toEqual({ ...rows, pending: restored });
    expect(yield* status).toEqual({ attempts: 2, switches: 2, target: live });
    yield* Effect.promise(() => reopened.put(manifestKey(restored), bytes));
  }
  if (scenario === "lost pointer reply") {
    // Reconstruct a crash after the conditional R2 write and before dispatch.
    expect(yield* advance(store, live, restored, false, Effect.void)).toBe(
      "ready",
    );
    yield* host.restart;
    yield* configure({ ...rules, revoked: [human] });
    expect((yield* deliver).status).toBe(403);
    yield* configure(hosted);
    const before = yield* environment;
    const offer = before.actions.find(({ action }) => action === "Deliver");
    if (!offer) return yield* Effect.die("Missing delivery offer");
    const reopened = yield* host.bucket;
    yield* Effect.promise(() => reopened.delete(manifestKey(restored)));
    expect((yield* environment).actions).toEqual([]);
    expect((yield* deliver).status).toBe(409);
    const bytes = yield* encodeTarget(restored);
    yield* Effect.promise(() => reopened.put(manifestKey(restored), bytes));
    yield* Effect.promise(() => reopened.delete(evidence));
    const after = yield* environment;
    expect(after.actions).toEqual([]);
    expect(after.history).toEqual(before.history);
    expect((yield* act(offer)).status).toBe(409);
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
    // Provider already switched. The same operator can acknowledge it
    // without fresh archive access or a second dispatch.
    yield* configure(hosted);
    const reopened = yield* host.bucket;
    yield* Effect.promise(() => reopened.delete(evidence));
    const retry = (yield* environment).actions.find(
      ({ action }) => action === "Deliver",
    );
    if (!retry) return yield* Effect.die("Missing delivery retry");
    expect((yield* act(retry)).status).toBe(200);
    expect((yield* environment).actions).toEqual([]);
    yield* Effect.promise(() => reopened.put(evidence, first.client.bytes));
  }
  expect(yield* result(yield* deliver)).toEqual(restored);
  expect(yield* result(yield* deliver)).toEqual(restored);
  expect(yield* status).toEqual({ attempts: 3, switches: 3, target: restored });
  expect(yield* matchesDesired(yield* host.bucket, restored)).toBe(true);
  expect((yield* client.recovery(human, "Reconcile", restored)).status).toBe(
    200,
  );
  const bindings = {
    ACCESS_POLICY: yield* json(hosted.policy),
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
            : scenario.startsWith("rewind") ||
                scenario === "refresh after claim" ||
                scenario === "late pilot" ||
                scenario === "occupied manifest" ||
                scenario === "stalled dispatch" ||
                scenario === "replacement operator expires"
              ? "approval"
              : undefined,
        );
      }),
    ),
  30000,
);
