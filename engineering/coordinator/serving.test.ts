import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import { releaseServingByHeader } from "../../src/hosts/environment-contract.ts";
import gateway from "../../src/hosts/gateway.ts";
import { Generation as ReleaseGeneration } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { manifestKey } from "./desired.ts";
import { Generation } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import {
  json,
  namespace,
  selected,
  success,
  type Keys,
} from "./selected-fixture.ts";
import type { Fault } from "./serving-fixture.ts";
import {
  access,
  human,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const providerFault = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  fault: typeof Fault.Type,
) {
  const provider = yield* host.provider;
  const response = yield* Effect.promise(() =>
    provider
      .get(provider.idFromName(scope))
      .fetch("https://provider.test" + fault, {
        method: "PUT",
      }),
  );
  expect(response.status).toBe(200);
});

const selectedServing = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { worker, env, run, put, target, request } = yield* selected(
    host,
    keys,
    scope,
    [],
  );
  const fetchSite = Effect.fnUntraced(function* (path: string) {
    const STORE = yield* host.bucket;
    return yield* Effect.promise(() =>
      worker.fetch(new Request("https://example.test" + path), {
        ...env,
        STORE,
        ENVIRONMENT_SCOPE: scope,
        ENVIRONMENTS: namespace(host),
      }),
    );
  });
  const bytes = Effect.gen(function* () {
    for (const [path, expected] of [
      ["/", "<h1>Selected guide</h1>"],
      ["/styles.css", "h1 {color: orange}"],
    ] as const) {
      const response = yield* fetchSite(path);
      expect(response.status).toBe(200);
      expect(yield* Effect.promise(() => response.text())).toBe(expected);
    }
  });
  yield* success(yield* run(human, "Request"));
  yield* success(yield* run(reviewer, "Approve"));
  yield* success(yield* run(runner, "Start"));
  const unserved = yield* host.request(
    scope,
    yield* request(human, "/_status", {}),
  );
  expect(unserved.status).toBe(200);
  expect(unserved.headers.has(releaseServingByHeader)).toBe(false);
  const before = yield* Clock.currentTimeMillis;
  yield* success(yield* run(runner, "Deliver"));
  const status = yield* host.request(
    scope,
    yield* request(human, "/_status", {}),
  );
  const servedBy = Number(status.headers.get(releaseServingByHeader));
  expect(servedBy).toBeGreaterThanOrEqual(before);
  expect(servedBy).toBeLessThanOrEqual(yield* Clock.currentTimeMillis);
  expect(yield* success(status)).toMatchObject({
    generation: 1,
    current: target.plan.release,
    currentEvidence: target.plan.evidence,
  });
  const live = Target.make({ ...target, generation: Generation.make(1) });
  yield* providerFault(host, "/unavailable");
  yield* bytes;
  expect((yield* run(observer, "Observe", live)).status).toBe(503);

  yield* providerFault(host, "/available");
  yield* put(scope + "/observation", {
    target: live,
    observer,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  });
  expect(yield* success(yield* run(observer, "Observe", live))).toMatchObject({
    result: "verified",
  });
  yield* providerFault(host, "/unavailable");
  yield* host.restart;
  yield* bytes;
  for (const path of ["/_status", "/_environment"]) {
    expect(
      (yield* host.request(scope, yield* request(human, path, {}))).status,
    ).toBe(503);
  }

  const store = yield* host.bucket;
  const asset = "assets/" + live.plan.release;
  const original = yield* Effect.promise(() => store.get(asset));
  if (!original) return yield* Effect.die("Missing serving asset");
  const bundle = yield* Effect.promise(() => original.text());
  yield* Effect.promise(() => store.delete(asset));
  expect((yield* fetchSite("/")).status).toBe(503);
  const corrupt = yield* json({
    html: Buffer.from("wrong bytes").toString("base64"),
    css: null,
  });
  yield* Effect.promise(() => store.put(asset, corrupt));
  expect((yield* fetchSite("/styles.css")).status).toBe(503);
  yield* Effect.promise(() => store.put(asset, bundle));
  yield* bytes;

  const patched = yield* host.request(
    scope,
    new Request("https://coordinator.test/_corrupt-applied", {
      method: "POST",
    }),
  );
  expect(patched.status).toBe(200);
  expect((yield* fetchSite("/")).status).toBe(503);
  yield* providerFault(host, "/available");
  const corruptState = yield* host.request(
    scope,
    yield* request(human, "/_status", {}),
  );
  expect(corruptState.status).toBe(503);
  expect(corruptState.headers.has(releaseServingByHeader)).toBe(false);
});

const pendingServing = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const stage = Effect.fnUntraced(function* (base: number) {
    const release = yield* access(
      host,
      keys,
      ReleaseGeneration.make(base),
      Target.fields.operation.make("promotion-" + base),
    );
    const { html, target, approve, accepted } = release;
    const asset = yield* json({
      html: Buffer.from(html).toString("base64"),
      css: null,
    });
    const store = yield* host.bucket;
    yield* Effect.promise(() =>
      store.put("assets/" + target.plan.release, asset),
    );
    yield* approve;
    yield* accepted(runner, "Start", "executing");
    return release;
  });
  const first = yield* stage(0);
  const live = Target.make({ ...first.target, generation: Generation.make(1) });
  yield* success(yield* first.run(runner, "Deliver"));
  yield* first.put(scope + "/observation", {
    target: live,
    observer,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  });
  yield* success(
    yield* first.post(observer, { action: "Observe", target: live }),
  );

  const policy = yield* json({
    ...first.rules.policy,
    changeScope: { organizationId: "example", projectId: "app" },
  });
  const page = Effect.gen(function* () {
    const STORE = yield* host.bucket;
    return yield* Effect.promise(() =>
      gateway.fetch(new Request("https://example.test/"), {
        STORE,
        ACCESS_POLICY: policy,
        ENVIRONMENT_SCOPE: scope,
        ENVIRONMENTS: namespace(host),
      }),
    );
  });
  const expectPage = Effect.fnUntraced(function* (html: Uint8Array) {
    const response = yield* page;
    expect(response.status).toBe(200);
    expect(
      new Uint8Array(yield* Effect.promise(() => response.arrayBuffer())),
    ).toEqual(Uint8Array.from(html));
  });

  const second = yield* stage(1);
  const next = Target.make({
    ...second.target,
    generation: Generation.make(2),
  });
  yield* providerFault(host, "/unavailable");
  // Neither Start nor a failed provider preflight can switch the provider.
  yield* expectPage(first.html);
  expect((yield* second.run(runner, "Deliver")).status).toBe(503);
  yield* expectPage(first.html);

  yield* providerFault(host, "/reject-switch");
  expect((yield* second.run(runner, "Deliver")).status).toBe(503);
  yield* providerFault(host, "/unavailable");
  expect((yield* page).status).toBe(503);

  // During pending delivery, the first release needs live confirmation.
  yield* providerFault(host, "/lose-reply");
  yield* expectPage(first.html);
  expect((yield* second.run(runner, "Deliver")).status).toBe(503);
  yield* expectPage(second.html);
  yield* second.configure({
    ...second.rules,
    policy: {
      ...second.rules.policy,
      changeScope: { organizationId: "example", projectId: "app" },
    },
  });
  const pending = yield* second.post(human, {}, scope, undefined, "/_status");
  yield* second.configure(second.rules);
  expect(pending.headers.has(releaseServingByHeader)).toBe(false);
  expect(yield* success(pending)).toMatchObject({
    generation: next.generation,
    current: next.plan.release,
    currentEvidence: next.plan.evidence,
  });

  const store = yield* host.bucket;
  const key = manifestKey(next);
  const manifest = yield* Effect.promise(() => store.get(key));
  if (!manifest) return yield* Effect.die("Missing pending manifest");
  const encoded = yield* Effect.promise(() => manifest.text());
  yield* Effect.promise(() => store.put(key, encoded + "\n"));
  expect((yield* page).status).toBe(503);
  yield* Effect.promise(() => store.put(key, encoded));
  yield* providerFault(host, "/unavailable");
  yield* host.restart;
  expect((yield* page).status).toBe(503);

  yield* providerFault(host, "/available");
  yield* expectPage(second.html);
  expect(yield* success(yield* second.run(runner, "Deliver"))).toEqual(next);
  yield* providerFault(host, "/unavailable");
  yield* expectPage(second.html);
});

test.each([
  [
    "acknowledged static bytes survive outage and restart, with corruption rejected",
    selectedServing,
  ],
  [
    "pending delivery needs live read-back and matching desired state",
    pendingServing,
  ],
] as const)(
  "%s",
  (_name, rehearse) =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) => rehearse(host, keys),
          keys.jwks,
          undefined,
          "serving",
        );
      }),
    ),
  30_000,
);
