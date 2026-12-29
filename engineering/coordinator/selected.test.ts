import { expect, test } from "bun:test";

import { Clock, ConfigProvider, Console, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import {
  EnvironmentInput,
  EnvironmentView,
} from "../../src/hosts/environment-contract.ts";
import { projectCommand } from "../../src/hosts/project-cli.ts";
import { Principal, State, initialState } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { matchesDesired, manifestKey, pointerKey } from "./desired.ts";
import { Scope } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { HistoryRow } from "./journal.ts";
import { verifyPilot } from "./proof.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import {
  approver,
  json,
  namespace,
  selected,
  success,
  type Keys,
} from "./selected-fixture.ts";
import {
  human,
  observer,
  reviewer,
  runner,
  scope as production,
} from "./signed-fixture.ts";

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
  const {
    run,
    put,
    target,
    move,
    evidence,
    request: query,
  } = yield* selected(host, keys, scope, revoked ? [approver] : []);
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
  if (scenario === "moved") {
    // Runner authority cannot be combined with the grants needed to
    // read this view. A human reader cannot deliver for that runner.
    const read = (who: string) =>
      query(who, "/_environment", {}).pipe(
        Effect.flatMap((request) => host.request(scope, request)),
      );
    expect((yield* read(runner)).status).toBe(403);
    const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
      yield* success(yield* read(human)),
    );
    expect(view.actions).toEqual([]);
    expect((yield* move).selection?.current).toBe(false);
  }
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

const clients = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { run, put, target, rules, worker, env, request, promote } =
    yield* selected(host, keys, production, []);
  const bindings = {
    ...env,
    ENVIRONMENT_SCOPE: production,
    ENVIRONMENTS: namespace(host),
  };
  const send = (req: Request) =>
    Effect.promise(() => worker.fetch(req, bindings));
  const post = (who: string, path: string, input: unknown) =>
    request(who, path, input).pipe(Effect.flatMap(send));
  const cli = Effect.gen(function* () {
    const response = yield* post(human, "/p/project", {
      name: "get_environment",
    });
    return yield* Schema.decodeUnknownEffect(EnvironmentView)(
      yield* success(response),
    );
  });
  const mcp = Effect.fnUntraced(function* (name: string, args: unknown = {}) {
    const response = yield* post(reviewer, "/p/mcp", {
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: { name, arguments: args },
    });
    const reply = yield* Schema.decodeUnknownEffect(
      Schema.Struct({
        result: Schema.Struct({ structuredContent: EnvironmentView }),
      }),
    )(yield* success(response));
    return reply.result.structuredContent;
  });

  expect((yield* post(human, "/_release", promote)).status).toBe(409);
  // Direct clients can claim a future generated name and then cancel.
  const base = "release-2-" + target.plan.id.slice(0, 32);
  const prior = { ...target, operation: Target.fields.operation.make(base) };
  yield* success(yield* run(human, "Request", prior));
  yield* success(yield* run(human, "Cancel", prior));
  const initial = yield* cli;
  expect(initial).toMatchObject({
    scope: production,
    phase: "idle",
    evidence: promote.evidence,
    candidate: "guide",
    generation: 0,
    current: null,
  });
  const offer = initial.actions.find((input) => input.action === "Request");
  if (!offer) return yield* Effect.die("Missing release request");
  expect(String(offer.operation)).toBe(base + "-1");
  expect(offer.planId).toBe(
    EnvironmentInput.fields.planId.make(target.plan.id),
  );
  const url = "https://example.test/p/environment";
  const token = yield* keys.token(human);
  const page = yield* send(
    new Request(url, { headers: { "Cf-Access-Jwt-Assertion": token } }),
  );
  expect(page.status).toBe(200);
  const html = yield* Effect.promise(() => page.text());
  const command = html
    .match(/name="command" value="([^"]+)"/)?.[1]
    ?.replaceAll("&quot;", '"');
  const input = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(EnvironmentInput),
  )(command);
  expect(input).toEqual(offer);
  const body = new URLSearchParams({ command: yield* json(input) }).toString();
  const reserved = yield* send(
    new Request(url, {
      method: "POST",
      body,
      headers: {
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": String(Buffer.byteLength(body)),
        "Cf-Access-Jwt-Assertion": token,
        Origin: "https://example.test",
        "Sec-Fetch-Site": "same-origin",
      },
    }),
  );
  expect(reserved.status).toBe(303);
  const pending = yield* cli;
  expect(pending.actions.map((input) => input.action)).not.toContain("Approve");
  const cancel = pending.actions.find((input) => input.action === "Cancel");
  if (!cancel) return yield* Effect.die("Missing cancellation");
  const review = yield* mcp("get_environment");
  expect(review.phase).toBe("reserved");
  const approve = review.actions.find((input) => input.action === "Approve");
  if (!approve) return yield* Effect.die("Missing independent approval");
  expect(approve).toEqual({ ...offer, action: "Approve" });
  const selfApproval = yield* post(human, "/p/project", {
    name: "act_environment",
    arguments: approve,
  });
  expect(selfApproval.status).toBe(409);
  expect((yield* mcp("act_environment", approve)).phase).toBe("approved");

  const selectedTarget = yield* Schema.decodeEffect(Target)({
    ...target,
    operation: offer.operation,
  });
  expect((yield* run(runner, "Start", selectedTarget)).status).toBe(200);
  expect((yield* run(runner, "Deliver", selectedTarget)).status).toBe(200);
  const serving = Effect.fnUntraced(function* (path: string) {
    const response = yield* send(new Request("https://example.test" + path));
    expect(response.status).toBe(200);
    return yield* Effect.promise(() => response.text());
  });
  expect(yield* serving("/")).toBe("<h1>Selected guide</h1>");
  expect(yield* serving("/styles.css")).toBe("h1 {color: orange}");
  expect((yield* cli).health).toBe("unknown");
  const stale = yield* post(human, "/p/project", {
    name: "act_environment",
    arguments: cancel,
  });
  expect(stale.status).toBe(409);
  const live = yield* Schema.decodeEffect(Target)({
    ...selectedTarget,
    generation: 1,
  });
  const observation = production + "/observation";
  const report = {
    target: live,
    observer,
    observedAt: yield* Clock.currentTimeMillis,
    healthy: true,
  };
  yield* put(observation, report);
  expect((yield* cli).health).toBe("unknown");
  expect((yield* run(observer, "Observe", live)).status).toBe(200);
  const final = yield* cli;
  expect(final).toMatchObject({
    generation: 1,
    current: target.plan.release,
    health: "healthy",
    phase: "idle",
  });
  expect(final.history.map(({ result, actor }) => [result, actor])).toEqual([
    ["verified", Principal.make(observer)],
    ["executing", Principal.make(runner)],
    ["approved", Principal.make(reviewer)],
    ["reserved", Principal.make(human)],
    ["cancelled", Principal.make(human)],
    ["reserved", Principal.make(human)],
  ]);
  // A later unsigned timestamp cannot refresh the observation accepted by the journal.
  const newer = yield* Clock.currentTimeMillis;
  expect(newer).toBeGreaterThan(report.observedAt);
  yield* put(observation, { ...report, observedAt: newer });
  expect((yield* cli).health).toBe("unknown");
  yield* put(observation, {
    ...report,
    observedAt: report.observedAt - 31_000,
  });
  expect((yield* cli).health).toBe("unknown");
  const control = yield* host.control;
  yield* Effect.promise(() => control.delete(observation));
  const missing = yield* cli;
  expect(missing.health).toBe("unknown");
  expect(missing.history).toEqual(final.history);

  // The gateway still recognises this admin. The coordinator must recheck its own grants.
  yield* put(production + "/rules", { ...rules, revoked: [human] });
  expect(
    (yield* post(human, "/p/project", { name: "get_environment" })).status,
  ).toBe(403);

  expect((yield* post(human, "/_release", { action: "status" })).status).toBe(
    403,
  );
  // Live control reads detect drift. The static route uses the durable switch acknowledgement.
  const providerStatus = post(reviewer, "/_release", { action: "status" });
  expect((yield* providerStatus).status).toBe(200);
  const provider = yield* host.provider;
  const drift = yield* json({
    previous: live,
    target: { ...live, operation: "external", generation: 2 },
  });
  const switched = yield* Effect.promise(() =>
    provider
      .get(provider.idFromName(production))
      .fetch("https://provider.test/", { method: "POST", body: drift }),
  );
  expect(switched.status).toBe(200);
  expect((yield* providerStatus).status).toBe(503);
  expect(yield* serving("/")).toBe("<h1>Selected guide</h1>");
  expect(yield* Effect.promise(() => env.STORE.head("release"))).toBeNull();
});

test(
  "signed clients approve one release and the gateway serves the delivered site",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime((host) => clients(host, keys), keys.jwks);
      }),
    ),
  30000,
);

const cliRoundTrip = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { worker, env, promote, target } = yield* selected(
    host,
    keys,
    production,
    [],
  );
  const bindings = {
    ...env,
    ENVIRONMENT_SCOPE: production,
    ENVIRONMENTS: namespace(host),
  };
  const origin = "https://example.test";
  const token = yield* keys.token(human);
  const lines: unknown[] = [];
  const output = new Proxy(yield* Console.Console, {
    get(target, key, receiver): unknown {
      return key === "log"
        ? (...values: unknown[]) => lines.push(...values)
        : Reflect.get(target, key, receiver);
    },
  });
  const endpoint = Object.assign(
    (url: unknown, init?: RequestInit) => {
      const request = new Request(String(url), init);
      expect(request.url).toBe(origin + "/p/project");
      expect(request.method).toBe("POST");
      expect(request.headers.get("X-Laranja-Command")).toBe("1");
      expect(
        request.headers.get("Cookie") === "CF_Authorization=" + token,
      ).toBe(true);
      request.headers.set("Cf-Access-Jwt-Assertion", token);
      return request
        .clone()
        .arrayBuffer()
        .then((body) => {
          request.headers.set("Content-Length", String(body.byteLength));
          return worker.fetch(request, bindings);
        });
    },
    { preconnect: fetch.preconnect },
  );
  yield* projectCommand(["environment", "get", "--json"]).pipe(
    Effect.provideService(Console.Console, output),
    // Effect 4.2.1 marks the HTTP transport stub unstable. Recheck on upgrade.
    // oxlint-disable-next-line effecttsgo/unstable-api-usage
    Effect.provideService(FetchHttpClient.Fetch, endpoint),
    Effect.provideService(
      ConfigProvider.ConfigProvider,
      ConfigProvider.fromUnknown({
        LARANJA_ACCESS_JWT: token,
        LARANJA_ORIGIN: origin,
      }),
    ),
  );
  expect(lines).toHaveLength(1);
  const view = yield* Schema.decodeUnknownEffect(
    Schema.fromJsonString(EnvironmentView),
  )(lines[0], { onExcessProperty: "error" });
  expect(view).toMatchObject({
    scope: production,
    evidence: promote.evidence,
    candidate: "guide",
    actions: [{ action: "Request", generation: 0, planId: target.plan.id }],
  });
});

test(
  "environment get CLI returns the signed coordinator's exact release offer",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime((host) => cliRoundTrip(host, keys), keys.jwks);
      }),
    ),
  30_000,
);

test(
  "signed delivery switches an isolated R2 origin and confirms it after restart",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const { run, target, put } = yield* selected(
                host,
                keys,
                production,
                [],
              );
              const live = yield* Schema.decodeEffect(Target)({
                ...target,
                generation: 1,
              });
              const key = "origin/" + production + "/current.json";
              const bucket = yield* host.origin;
              yield* success(yield* run(human, "Request"));
              yield* success(yield* run(reviewer, "Approve"));
              yield* success(yield* run(runner, "Start"));
              expect(yield* Effect.promise(() => bucket.head(key))).toBeNull();
              expect((yield* run(runner, "Deliver")).status).toBe(200);
              const store = yield* host.bucket;
              expect(yield* Effect.promise(() => store.head(key))).toBeNull();
              expect(yield* matchesDesired(store, live)).toBe(true);
              yield* put(production + "/observation", {
                target: live,
                observer,
                observedAt: yield* Clock.currentTimeMillis,
                healthy: true,
              });
              yield* host.restart;
              const reopened = yield* host.origin;
              expect(
                yield* Effect.promise(() =>
                  reopened.get(key).then((entry) => entry?.json()),
                ),
              ).toEqual(live);
              expect(
                yield* success(yield* run(observer, "Observe", live)),
              ).toMatchObject({ result: "verified" });
            }),
          keys.jwks,
          undefined,
          "origin",
        );
      }),
    ),
  30000,
);
