import { expect } from "bun:test";
import { createHash } from "node:crypto";

import { Clock, Effect, Schema } from "effect";

import { releaseServingByHeader } from "../../src/hosts/environment-contract.ts";
import { encodeFence, fenceMaxSize, State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance } from "./desired.ts";
import type { identities } from "./identity-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import type { access } from "./signed-fixture.ts";
import { history } from "./static-fixture.ts";

type Fixture = Pick<
  Effect.Success<ReturnType<typeof access>>,
  | "html"
  | "bytes"
  | "target"
  | "put"
  | "post"
  | "recovery"
  | "configure"
  | "rules"
>;

export const rehearse = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  fixture: Fixture,
  pauseMode: "new" | "interrupted",
) {
  const { target, post, put, configure, rules } = fixture;
  const { scope } = target;
  const { state, serving, retained: prior } = yield* history("admitted");
  const applied = yield* Schema.decodeEffect(Target)({
    scope,
    operation: "initial",
    generation: state.generation,
    plan: {
      kind: "static",
      release: serving.digest,
      id: serving.fact.promotionId,
      evidence: serving.evidence,
    },
  });
  const bucket = yield* host.bucket;
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const stageBundle = Effect.fnUntraced(function* (
    digest: string,
    html: Uint8Array,
  ) {
    const encoded = yield* Schema.encodeEffect(Schema.Uint8ArrayFromBase64)(
      html,
    );
    const bundle = yield* encode({ html: encoded, css: null });
    const store = yield* host.bucket;
    yield* Effect.promise(() => store.put("assets/" + digest, bundle));
  });
  for (const site of [prior, serving]) {
    yield* stageBundle(site.digest, site.html);
    const proof = yield* encode(site.proof);
    yield* Effect.promise(() => bucket.put("verified/" + site.evidence, proof));
  }
  const first = yield* Schema.decodeEffect(State)({
    generation: 16,
    current: prior.digest,
    previous: null,
    currentEvidence: prior.evidence,
  });
  const earlier = yield* Schema.decodeEffect(Target)({
    scope,
    operation: "earlier",
    generation: first.generation,
    plan: {
      kind: "static",
      release: prior.digest,
      id: prior.fact.promotionId,
      evidence: prior.evidence,
    },
  });
  const switchPilot = Effect.fnUntraced(function* (
    previous: typeof Target.Type | null,
    next: typeof Target.Type,
  ) {
    expect(yield* advance(bucket, previous, next, false, Effect.void)).toBe(
      "ready",
    );
    const ns = yield* host.provider;
    const body = yield* encode({ previous, target: next });
    const boot = yield* Effect.promise(() =>
      ns
        .get(ns.idFromName(scope))
        .fetch("https://provider.test/", { method: "POST", body }),
    );
    expect(boot.status).toBe(200);
  });
  const original = yield* encode(state);
  const bytes = yield* encode(first);
  const firstWrite = yield* Effect.promise(() => bucket.put("release", bytes));
  yield* switchPilot(null, earlier);
  const operator = "user:owner";
  const agent = "service:bot.access";
  const runner = "service:runner.access";
  const observer = "service:observer.access";
  let selected: typeof Target.Type = earlier;
  const stageOrder = Effect.fnUntraced(function* (
    instruction: unknown,
    suffix = "",
    prefix = "",
  ) {
    const text =
      prefix +
      (yield* encode({ operator, instruction, target: selected })) +
      suffix;
    const control = yield* host.control;
    yield* Effect.promise(() => control.put(scope + "/handover", text));
    return createHash("sha256").update(text, "utf8").digest("hex");
  });
  const submit = Effect.fnUntraced(function* (who: string, ...pins: string[]) {
    const assertion = yield* keys.token(who);
    const headers = new Headers({ "Cf-Access-Jwt-Assertion": assertion });
    for (const pin of pins) headers.append("X-Laranja-Order", pin);
    return yield* host.request(
      scope,
      new Request("https://coordinator.test/_handover", {
        method: "POST",
        headers,
      }),
    );
  });
  const move = Effect.fnUntraced(function* (
    instruction: unknown,
    who: string = operator,
  ) {
    return yield* submit(who, yield* stageOrder(instruction));
  });
  const step = Effect.fnUntraced(function* (
    instruction: unknown,
    expected: object,
  ) {
    const pin = yield* stageOrder(instruction);
    const response = yield* submit(operator, pin);
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toMatchObject(
      expected,
    );
    return pin;
  });
  const request = (epoch: string) =>
    post(agent, { action: "Request", target }, scope, epoch);
  const pause = { _tag: "Pause", scope, epoch: 1 };
  const activate = { _tag: "Activate", scope, epoch: 2 };
  const readRelease = Effect.gen(function* () {
    const store = yield* host.bucket;
    const entry = yield* Effect.promise(() => store.get("release"));
    if (!entry) return yield* Effect.die("Missing pilot pointer");
    const text = yield* Effect.promise(() => entry.text());
    return { text, version: entry.version };
  });
  const firstImport = {
    _tag: "Import",
    scope,
    original: first,
    expected: first,
  };
  const firstPin = yield* stageOrder(firstImport);
  expect((yield* submit(operator)).status).toBe(403);
  expect((yield* submit(operator, firstPin.toUpperCase())).status).toBe(403);
  expect((yield* submit(operator, firstPin.slice(1))).status).toBe(403);
  expect((yield* submit(operator, firstPin, firstPin)).status).toBe(403);
  yield* stageOrder(firstImport, "", "\uFEFF");
  expect((yield* submit(operator, firstPin)).status).toBe(409);
  yield* stageOrder(firstImport, "\n");
  expect((yield* submit(operator, firstPin)).status).toBe(409);
  expect((yield* move(pause)).status).toBe(409);
  expect(yield* readRelease).toEqual({
    text: bytes,
    version: firstWrite.version,
  });
  yield* step(firstImport, { writer: "pilot", epoch: 1, pointer: first });
  // A final in-flight pilot write wins before its former ETag can be fenced.
  const old = yield* Effect.promise(() =>
    bucket.put("release", original, {
      onlyIf: { etagMatches: firstWrite.etag },
    }),
  );
  if (!old) return yield* Effect.die("pilot write lost");
  expect((yield* move(pause)).status).toBe(409);
  expect((yield* request("3")).status).toBe(409);
  yield* switchPilot(earlier, applied);
  selected = applied;
  const start = { _tag: "Import", scope, original: state, expected: state };
  expect((yield* move(start, agent)).status).toBe(403);
  expect(
    (yield* move({ ...start, expected: { ...state, generation: 18 } })).status,
  ).toBe(409);
  const imported = { writer: "pilot", epoch: 1, pointer: state };
  yield* step(start, imported);
  expect((yield* request("1")).status).toBe(409);

  // An identical rewrite preserves the ETag but invalidates the staged version.
  const { etag, version } = yield* Effect.promise(() =>
    bucket.put("release", original),
  );
  const staleVersion = old.version;
  expect(etag).toBe(old.etag);
  expect(version).not.toBe(staleVersion);
  expect((yield* move(pause)).status).toBe(409);
  yield* step(start, imported);
  const marker = yield* encodeFence(version, state);
  const paused = { writer: "paused", epoch: 2, pointer: state };
  if (pauseMode === "interrupted") {
    // Reconstruct the durable checkpoint after the conditional R2 write and
    // before the SQLite transition. Retrying must recognise those exact bytes.
    const checkpoint = yield* Effect.promise(() =>
      bucket.put("release", marker, { onlyIf: { etagMatches: etag } }),
    );
    if (!checkpoint) return yield* Effect.die("Pause checkpoint write lost");
    const checkpointVersion = checkpoint.version;
    yield* host.restart;
    expect((yield* move(activate)).status).toBe(409);
    expect((yield* request("3")).status).toBe(409);
    yield* step(pause, paused);
    expect(yield* readRelease).toEqual({
      text: marker,
      version: checkpointVersion,
    });
  } else {
    yield* step(pause, paused);
  }
  const fenced = yield* readRelease;
  expect(fenced.text).toBe(marker);
  expect((yield* request("2")).status).toBe(409);
  const pausedStore = yield* host.bucket;
  expect(
    yield* Effect.promise(() =>
      pausedStore.put("release", original, {
        onlyIf: { etagMatches: etag },
      }),
    ),
  ).toBeNull();
  yield* host.restart;
  const pausePin = yield* step(pause, paused);
  expect(yield* readRelease).toEqual(fenced);
  yield* stageOrder(activate);
  expect((yield* submit(operator, pausePin)).status).toBe(409);
  expect((yield* request("3")).status).toBe(409);
  yield* step(activate, { writer: "coordinator", epoch: 3 });
  expect((yield* request("2")).status).toBe(409);
  const activeStore = yield* host.bucket;
  for (const body of [
    "Paused for coordinator handover " + version,
    yield* encodeFence(staleVersion, state),
    yield* encodeFence(version, first),
    "\uFEFF" + marker,
    marker + " ",
    marker.padEnd(fenceMaxSize + 1, " "),
  ]) {
    yield* Effect.promise(() => activeStore.put("release", body));
    expect((yield* request("3")).status).toBe(409);
    expect((yield* move(activate)).status).toBe(409);
  }
  yield* Effect.promise(() => activeStore.put("release", marker));
  const accept = Effect.fnUntraced(function* (
    who: string,
    action: string,
    result: string,
  ) {
    const response = yield* post(who, { action, target }, scope, "3");
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toMatchObject(
      { result },
    );
  });
  yield* accept(agent, "Request", "reserved");
  const restore = { _tag: "Restore", scope, epoch: 3 };
  expect((yield* move(restore)).status).toBe(409);
  yield* accept("user:check", "Approve", "approved");
  yield* accept(runner, "Start", "executing");
  const live = yield* Schema.decodeEffect(Target)({
    ...target,
    generation: 18,
  });
  const delivered = yield* post(
    runner,
    { action: "Deliver", target },
    scope,
    "3",
  );
  expect(yield* Effect.promise<unknown>(() => delivered.json())).toEqual(live);
  selected = live;
  const reconcile = (epoch: string) =>
    fixture.recovery(operator, "Reconcile", live, epoch);
  expect((yield* reconcile("2")).status).toBe(409);
  expect((yield* reconcile("3")).status).toBe(200);
  expect((yield* move(restore)).status).toBe(409);
  expect((yield* readRelease).text).toBe(marker);
  yield* host.restart;
  yield* put(scope + "/observation", {
    observer,
    target: live,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  });
  const observed = yield* post(
    observer,
    { action: "Observe", target: live },
    scope,
    "3",
  );
  expect(yield* Effect.promise<unknown>(() => observed.json())).toMatchObject({
    result: "verified",
  });
  expect((yield* readRelease).text).toBe(marker);
  const latest = {
    generation: 18,
    current: target.plan.release,
    currentEvidence: target.plan.evidence,
    previous: state.current,
    previousEvidence: state.currentEvidence,
  };
  const scopedRules = {
    ...rules,
    policy: {
      ...rules.policy,
      changeScope: { organizationId: "example", projectId: "app" },
    },
  };
  const checkStatus = Effect.fnUntraced(function* (
    epoch: string,
    stamped: boolean,
  ) {
    const response = yield* post(operator, {}, scope, epoch, "/_status");
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toEqual(
      latest,
    );
    expect(response.headers.has(releaseServingByHeader)).toBe(stamped);
  });
  yield* configure(scopedRules);
  yield* checkStatus("3", true);
  yield* checkStatus("2", false);
  yield* configure(rules);
  const expected = { writer: "pilot", epoch: 4, pointer: latest };
  expect((yield* move(restore)).status).toBe(409);
  yield* stageBundle(target.plan.release, fixture.html);
  expect((yield* move(restore)).status).toBe(409);
  const restoredStore = yield* host.bucket;
  yield* Effect.promise(() =>
    restoredStore.put("verified/" + target.plan.evidence, fixture.bytes),
  );
  yield* step(restore, expected);
  yield* host.restart;
  yield* step(restore, expected);
  const retained = yield* host.bucket;
  const release = yield* Effect.promise(() => retained.get("release"));
  expect(
    yield* Effect.promise<unknown>(
      () => release?.json() ?? Promise.resolve(null),
    ),
  ).toEqual(latest);
  const replay = yield* request("3");
  expect(yield* Effect.promise<unknown>(() => replay.json())).toMatchObject({
    result: "reserved",
    generation: 17,
    actor: agent,
    delegator: operator,
  });
  expect(
    (yield* post(
      operator,
      { action: "Request", target: { ...target, operation: "other" } },
      scope,
      "3",
    )).status,
  ).toBe(409);
  yield* configure(scopedRules);
  yield* checkStatus("3", false);
  yield* checkStatus("4", false);
  const provider = yield* host.provider;
  const result = yield* Effect.promise(() =>
    provider.get(provider.idFromName(scope)).fetch("https://provider.test/"),
  );
  expect(yield* Effect.promise<unknown>(() => result.json())).toEqual({
    attempts: 3,
    switches: 3,
    target: live,
  });
});
