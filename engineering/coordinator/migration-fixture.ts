import { expect } from "bun:test";
import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";

import { Clock, Effect, Schema } from "effect";

import { releaseServingByHeader } from "../../src/hosts/environment-contract.ts";
import { load } from "../../src/hosts/preview-receipt.ts";
import { readPilotRelease } from "../../src/hosts/production-release.ts";
import { encodeFence, fenceMaxSize, State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance } from "./desired.ts";
import type { identities } from "./identity-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { type access, human as operator } from "./signed-fixture.ts";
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
    const store = yield* host.bucket;
    expect(yield* advance(store, previous, next, false, Effect.void)).toBe(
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
  const { etag: firstEtag, version: firstVersion } = yield* Effect.promise(() =>
    bucket.put("release", bytes),
  );
  yield* switchPilot(null, earlier);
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
  const handoverRequest = Effect.fnUntraced(function* (
    path: "/_handover" | "/_import-status",
    who: string,
    pins: readonly string[],
    body?: string,
  ) {
    const assertion = yield* keys.token(who);
    const headers = new Headers({ "Cf-Access-Jwt-Assertion": assertion });
    for (const pin of pins) headers.append("X-Laranja-Order", pin);
    return yield* host.request(
      scope,
      new Request("https://coordinator.test" + path, {
        method: "POST",
        headers,
        ...(body !== undefined ? { body } : {}),
      }),
    );
  });
  const submit = (who: string, ...pins: string[]) =>
    handoverRequest("/_handover", who, pins);
  const readImport = (who: string, pin: string, body?: string) =>
    handoverRequest("/_import-status", who, [pin], body);
  const expectStaged = Effect.fnUntraced(function* (
    response: Pick<Response, "status" | "json"> & {
      readonly headers: { get: (name: string) => string | null };
    },
    staged: boolean,
  ) {
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    expect(yield* Effect.promise<unknown>(() => response.json())).toEqual({
      staged,
    });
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
  const recordVersions = (
    bucket: Effect.Success<CoordinatorRuntime["bucket"]>,
  ) =>
    Effect.promise(() => bucket.list()).pipe(
      Effect.map(({ objects }) =>
        objects.map(({ key, version }) => ({ key, version })),
      ),
    );
  const records = Effect.gen(function* () {
    const namespace = yield* host.provider;
    const provider = yield* Effect.promise(() =>
      namespace
        .get(namespace.idFromName(scope))
        .fetch("https://provider.test/"),
    );
    return {
      store: yield* recordVersions(yield* host.bucket),
      control: yield* recordVersions(yield* host.control),
      provider: yield* Effect.promise<unknown>(() => provider.json()),
    };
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
    version: firstVersion,
  });
  const pin = yield* stageOrder(firstImport);
  expect((yield* readImport(agent, pin)).status).toBe(403);
  const otherAdmin = "user:other-admin";
  yield* configure({
    ...rules,
    policy: {
      ...rules.policy,
      members: [
        ...rules.policy.members,
        { principal: otherAdmin, team: "ops" },
      ],
    },
    expiries: [
      ...rules.expiries,
      {
        principal: otherAdmin,
        expires: (yield* Clock.currentTimeMillis) + 60_000,
      },
    ],
  });
  expect((yield* readImport(otherAdmin, pin)).status).toBe(403);
  yield* configure({ ...rules, revoked: [operator] });
  expect((yield* readImport(operator, pin)).status).toBe(403);
  yield* configure(rules);
  expect((yield* readImport(operator, "0".repeat(64))).status).toBe(409);
  expect((yield* readImport(operator, pin, "{}")).status).toBe(400);
  const proofKey = "verified/" + prior.evidence;
  const proof = yield* Effect.promise(() => bucket.get(proofKey));
  if (!proof) return yield* Effect.die("Missing fixture proof");
  const proofText = yield* Effect.promise(() => proof.text());
  yield* Effect.promise(() => bucket.delete(proofKey));
  expect((yield* readImport(operator, pin)).status).toBe(409);
  yield* Effect.promise(() => bucket.put(proofKey, proofText));
  const beforeReadback = yield* records;
  const origin = "https://pilot.example.test";
  const assertion = yield* keys.token(operator);
  const relayHeaders = {
    "Cf-Access-Jwt-Assertion": assertion,
    "Content-Length": "0",
    "X-Laranja-Order": pin,
  };
  const expose = (channel: "admin" | "import-status") =>
    host.restartWithRelay({ channel, origin, orderDigest: pin });
  const admin = host.operatorRequest(
    origin + "/p/coordinator-admin",
    relayHeaders,
  );
  const inspect = host.operatorRequest(
    origin + "/p/coordinator-import-status",
    relayHeaders,
  );
  yield* expose("import-status");
  yield* expectStaged(yield* inspect, false);
  yield* expectStaged(yield* inspect, false);
  expect(yield* records).toEqual(beforeReadback);
  yield* expose("admin");
  expect((yield* inspect).status).toBe(404);

  // Let the real relay finish dispatching, then drop the reply at the client.
  const { body: unobserved, status } = yield* admin;
  expect(status).toBe(200);
  if (unobserved) yield* Effect.promise(() => unobserved.cancel());
  yield* expose("import-status");
  expect((yield* admin).status).toBe(404);
  expect(
    (yield* host.operatorRequest(origin + "/_handover", relayHeaders)).status,
  ).toBe(404);

  // Stage the already-expired grant explicitly so the test uses no wall-clock wait.
  const withOperatorExpiry = (expires: number) => ({
    ...rules,
    expiries: rules.expiries.map((grant) =>
      grant.principal === operator ? { ...grant, expires } : grant,
    ),
  });
  const now = yield* Clock.currentTimeMillis;
  yield* configure(withOperatorExpiry(now - 1));
  expect((yield* readImport(operator, pin)).status).toBe(403);
  const expired = yield* inspect;
  expect(expired.status).toBe(503);
  expect(expired.headers.get("Cache-Control")).toBe("no-store");
  expect(yield* Effect.promise(() => expired.text())).toBe("");

  const inspectionRules = withOperatorExpiry(
    (yield* Clock.currentTimeMillis) + 600_000,
  );
  yield* configure(inspectionRules);
  const beforeInspection = yield* records;
  yield* expectStaged(yield* readImport(operator, pin), true);
  yield* expectStaged(yield* inspect, true);
  yield* expectStaged(yield* inspect, true);
  expect(yield* records).toEqual(beforeInspection);
  const rulesKey = scope + "/rules";
  expect(
    beforeInspection.control.filter(({ key }) => key !== rulesKey),
  ).toEqual(beforeReadback.control.filter(({ key }) => key !== rulesKey));
  expect(beforeInspection.store).toEqual(beforeReadback.store);
  expect(beforeInspection.provider).toEqual(beforeReadback.provider);
  expect(yield* readRelease).toEqual({ text: bytes, version: firstVersion });
  const servingStore = yield* host.bucket;
  expect(yield* readPilotRelease(servingStore)).toMatchObject({
    state: first,
    etag: firstEtag,
  });
  const served = yield* load(servingStore, prior.digest);
  expect(served).toEqual({ html: Buffer.from(prior.html), css: null });
  expect((yield* request("1")).status).toBe(409);
  yield* host.restart;
  expect((yield* inspect).status).toBe(404);
  // A final in-flight pilot write wins before its former ETag can be fenced.
  const liveStore = yield* host.bucket;
  const old = yield* Effect.promise(() =>
    liveStore.put("release", original, {
      onlyIf: { etagMatches: firstEtag },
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
  const newPin = yield* stageOrder(start);
  expect((yield* readImport(operator, newPin)).status).toBe(409);
  const startPin = yield* step(start, imported);
  yield* expectStaged(yield* readImport(operator, startPin), true);
  expect((yield* request("1")).status).toBe(409);

  // This Pause could run through the write relay while the source is current.
  const pauseOrder = yield* stageOrder(pause);
  const beforeRejectedPause = yield* records;
  expect((yield* readImport(operator, pauseOrder)).status).toBe(409);
  expect(yield* records).toEqual(beforeRejectedPause);
  yield* stageOrder(start);

  // An identical rewrite preserves the ETag but invalidates the staged version.
  const { etag, version } = yield* Effect.promise(() =>
    liveStore.put("release", original),
  );
  const staleVersion = old.version;
  expect(etag).toBe(old.etag);
  expect(version).not.toBe(staleVersion);
  expect((yield* readImport(operator, startPin)).status).toBe(409);
  expect((yield* move(pause)).status).toBe(409);
  yield* step(start, imported);
  const marker = yield* encodeFence(version, state);
  const paused = { writer: "paused", epoch: 2, pointer: state };
  if (pauseMode === "interrupted") {
    // Reconstruct the durable checkpoint after the conditional R2 write and
    // before the SQLite transition. Retrying must recognise those exact bytes.
    const checkpoint = yield* Effect.promise(() =>
      liveStore.put("release", marker, { onlyIf: { etagMatches: etag } }),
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
  const afterPause = yield* stageOrder(start);
  expect((yield* readImport(operator, afterPause)).status).toBe(409);
  expect(yield* readRelease).toEqual(fenced);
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
    ...inspectionRules,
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
  yield* configure(inspectionRules);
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
