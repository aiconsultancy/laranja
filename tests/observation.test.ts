import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { settingsPage } from "../src/hosts/dashboard.ts";
import { hash } from "../src/hosts/import-site.ts";
import {
  observation,
  ObservationInput,
  ObservationQuery,
  ObservationView,
} from "../src/hosts/observation.ts";
import { ProjectConfig } from "../src/hosts/project-config.ts";
import { initialState, State } from "../src/release/index.ts";
import { authorize, fixture, policy, sign } from "./site-fixture.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
export type Contract = [
  Has<"ObservationTarget", typeof ObservationInput.Type.target>,
  Has<"ProbeStartedAt", typeof ObservationInput.Type.measuredAt>,
  Has<
    "ReportReceivedAt",
    NonNullable<typeof ObservationView.Type.report>["receivedAt"]
  >,
  Has<
    "HttpFailureStatus",
    Extract<typeof ObservationInput.Type.result, { kind: "failed" }>["status"]
  >,
  Has<
    "ObservationIncidentId",
    (typeof ObservationView.Type.incidents)[number]["id"]
  >,
];

const scope = { organizationId: "studio", projectId: "site" };
const config = {
  ...policy,
  changeScope: scope,
  members: [...policy.members, { principal: "user:check", team: "build" }],
};
const actor = (
  who = "check",
  options: typeof policy = config,
  url = "https://example.com/p/",
) =>
  Effect.promise(() => sign(who)).pipe(
    Effect.flatMap((token) =>
      authorize(
        JSON.stringify(options),
        new Request(url, {
          headers: { "Cf-Access-Jwt-Assertion": token },
        }),
      ),
    ),
    TestClock.withLive,
  );
const current = hash("html");
const deployed = Schema.decodeSync(State)({
  generation: 1,
  current,
  previous: null,
});
const next = Schema.decodeSync(State)({
  generation: 2,
  current: hash("new"),
  previous: current,
});
const read = () => Effect.succeed(deployed);
const probe = (view: typeof ObservationView.Type, measuredAt = 100000) =>
  Schema.decodeSync(ObservationInput)({
    generation: view.generation,
    current: view.current ?? current,
    target: view.target,
    measuredAt,
    result: { kind: "served", digest: current },
  });
const denied = <A>(call: Effect.Effect<A, Response>) =>
  Effect.flip(call).pipe(Effect.map((response) => response.status));

test("an observation describes a verified artefact for a bounded time without changing production", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const site = observation(env.STORE, yield* actor(), read);
      expect(yield* site.get({})).toMatchObject({
        reason: "missing",
        nextAction: "probe",
      });
      yield* TestClock.setTime(100001);
      const input = probe(yield* site.get({}));
      const view = yield* site.report(input);
      expect(view.status).toBe("healthy");
      expect(view.nextAction).toBe("none");
      const alias = observation(
        env.STORE,
        yield* actor("check", config, "https://other.example.com/p/"),
        read,
      );
      expect((yield* alias.get({})).reason).toBe("missing");
      expect(yield* denied(alias.report(input))).toBe(409);
      expect(
        (yield* Schema.encodeEffect(ObservationView)(view)).report,
      ).toEqual({
        ...input,
        receivedAt: 100001,
        verifier: "user:check",
      });
      expect(values.has("release")).toBe(false);
      expect(yield* Schema.encodeEffect(ObservationView)(view)).toEqual(view);
      expect(yield* Schema.encodeEffect(ObservationInput)(input)).toEqual(
        input,
      );
      expect(yield* denied(site.report(input))).toBe(409);
      expect(yield* denied(site.report(probe(view, 100002)))).toBe(409);
      yield* TestClock.setTime(160000);
      const expired = yield* site.get({});
      expect(expired.status).toBe("unknown");
      expect(expired.reason).toBe("expired");
      expect(expired.nextAction).toBe("probe");
      expect(Schema.is(ObservationView)({ ...expired, canReport: false })).toBe(
        false,
      );
      expect(
        Schema.is(ObservationView)({ ...expired, nextAction: "ask-verifier" }),
      ).toBe(false);
      expect(expired.report).toBeUndefined();
      expect(expired.lastReliable).toEqual(view.report);
      expect(yield* denied(site.report(input))).toBe(409);
      expect(
        yield* denied(
          site.report({
            ...probe(view, 160000),
            current: next.current ?? input.current,
          }),
        ),
      ).toBe(409);
      expect(
        yield* observation(env.STORE, yield* actor(), () =>
          Effect.succeed(initialState),
        ).get({}),
      ).toMatchObject({
        reason: "not-deployed",
        canReport: false,
        nextAction: "check-release-status",
      });
      for (const invalid of [{ extra: "x" }, 1, ["x"]])
        expect(Schema.is(ObservationQuery)(invalid)).toBe(false);
      for (const invalid of [
        { target: "" },
        { current: null },
        { measuredAt: -1 },
        { result: { kind: "failed", status: 200 } },
        { result: { kind: "served", digest: null } },
      ])
        expect(Schema.is(ObservationInput)({ ...input, ...invalid })).toBe(
          false,
        );
      expect(Schema.is(ObservationView)({ ...view, status: "failed" })).toBe(
        false,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("distinguish returned error responses, wrong bytes and lost observation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const site = observation(env.STORE, yield* actor(), read);
      const view = yield* site.get({});
      yield* TestClock.setTime(100003);
      for (const [offset, result, status, action] of [
        [0, { kind: "failed", status: 503 }, "unhealthy", "check-route"],
        [
          1,
          { kind: "served", digest: hash("wrong") },
          "unhealthy",
          "check-release",
        ],
        [2, { kind: "unreachable" }, "unreachable", "check-route"],
      ] as const) {
        const value = yield* site.report(
          yield* Schema.decodeEffect(ObservationInput)({
            ...probe(view, 100000 + offset),
            result,
          }),
        );
        expect(value.status).toBe(status);
        expect(value.nextAction).toBe(action);
        expect(yield* site.get({})).toEqual(value);
      }
      expect(yield* denied(site.report(probe(view)))).toBe(409);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("read, submit and current verifier permissions are independent and scoped to the exact target", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const site = observation(env.STORE, yield* actor(), read);
      const admin = observation(env.STORE, yield* actor("owner"), read);
      const viewer = observation(env.STORE, yield* actor("reader"), read);
      const revoked = observation(
        env.STORE,
        yield* actor("owner", { ...policy, changeScope: scope }),
        read,
      );
      const noScope = observation(
        env.STORE,
        yield* actor("owner", policy),
        read,
      );
      const other = observation(
        env.STORE,
        yield* actor("check", {
          ...config,
          audience: policy.audience,
          changeScope: { ...scope, projectId: "another" },
        }),
        read,
      );
      const advanced = observation(env.STORE, yield* actor(), () =>
        Effect.succeed(next),
      );
      yield* TestClock.setTime(100001);
      const input = probe(yield* site.get({}));
      yield* site.report(input);
      expect((yield* admin.get({})).status).toBe("healthy");
      expect(yield* denied(admin.report(input))).toBe(403);
      expect(yield* denied(noScope.get({}))).toBe(403);
      expect(yield* denied(viewer.get({}))).toBe(403);
      expect(yield* denied(viewer.report(input))).toBe(403);
      const invalid = yield* revoked.get({});
      expect(invalid.reason).toBe("revoked");
      expect(invalid.nextAction).toBe("ask-verifier");
      expect(invalid.report).toBeUndefined();
      for (const recipient of [other, advanced]) {
        expect((yield* recipient.get({})).reason).toBe("missing");
        expect(yield* denied(recipient.report(input))).toBe(409);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("one incident retains the first failure, latest sighting and independently verified recovery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const signer = yield* actor();
      const site = observation(env.STORE, signer, read);
      yield* TestClock.setTime(100003);
      const view = yield* site.get({});
      const good = yield* site.report(probe(view, 100000));
      const failure = yield* Schema.decodeEffect(ObservationInput)({
        ...probe(view, 100001),
        result: { kind: "failed", status: 503 },
      });
      const first = yield* site.report(failure);
      const lost = yield* site.report({
        ...probe(view, 100002),
        result: { kind: "unreachable" },
      });
      expect(lost.lastReliable).toEqual(first.report);
      expect(lost.lastReliable).not.toEqual(good.report);
      expect(lost.incidents).toHaveLength(1);
      const [incident] = lost.incidents;
      expect(incident?.id).toEqual(first.incidents[0]?.id);
      expect(incident?.first).toEqual(first.report);
      expect(incident?.latest).toEqual(lost.report);
      expect(incident?.count).toBe(2);
      expect(yield* denied(site.report(failure))).toBe(409);
      expect(values.size).toBe(1);
      const restarted = observation(env.STORE, signer, read);
      expect(yield* restarted.get({})).toEqual(lost);
      expect(
        Schema.is(ObservationView)({
          ...lost,
          incidents: [{ ...lost.incidents[0], id: "incident" }],
        }),
      ).toBe(false);
      yield* TestClock.setTime(160002);
      const expired = yield* restarted.get({});
      expect(expired.status).toBe("unknown");
      expect(expired.incidents).toEqual(lost.incidents);
      expect(expired.lastReliable).toEqual(first.report);
      const recovered = yield* restarted.report(probe(view, 160002));
      expect(recovered.incidents).toHaveLength(1);
      const [closed] = recovered.incidents;
      expect(closed?.id).toEqual(incident?.id);
      expect(closed?.first).toEqual(incident?.first);
      expect(closed?.latest).toEqual(incident?.latest);
      expect(closed?.recovered).toEqual(recovered.report);
      expect(recovered.status).toBe("healthy");
      expect(yield* Schema.encodeEffect(ObservationView)(recovered)).toEqual(
        recovered,
      );
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("same-digest rollback cannot reuse an old result and keeps the failed generation in history", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const signer = yield* actor();
      const earlier = observation(env.STORE, signer, read);
      const failing = observation(env.STORE, signer, () =>
        Effect.succeed(next),
      );
      const rollback = observation(env.STORE, signer, () =>
        Effect.succeed(
          Schema.decodeSync(State)({
            generation: 3,
            current,
            previous: next.current,
          }),
        ),
      );
      const isolated = observation(
        env.STORE,
        yield* actor("check", {
          ...config,
          changeScope: { ...scope, projectId: "sibling" },
        }),
        read,
      );
      yield* TestClock.setTime(100003);
      const first = probe(yield* earlier.get({}));
      yield* earlier.report(first);
      const failed = yield* failing.report(
        yield* Schema.decodeEffect(ObservationInput)({
          ...probe(yield* failing.get({}), 100001),
          result: { kind: "failed", status: 503 },
        }),
      );
      const fresh = yield* rollback.get({});
      expect(fresh.current).toBe(first.current);
      expect(fresh.status).toBe("unknown");
      expect(fresh.report).toBeUndefined();
      expect(fresh.lastReliable).toEqual(failed.report);
      expect(fresh.incidents).toEqual(failed.incidents);
      const page = yield* settingsPage({
        config: yield* Schema.decodeEffect(ProjectConfig)({
          scope,
          origin: "default",
          revision: 0,
          guidance: "",
          warningHours: 2,
          canEdit: false,
        }),
        observation: fresh,
      });
      const html = yield* Effect.promise(() => page.text());
      expect(html).toContain("Unknown");
      expect(html).toContain("Last reliable check");
      expect(html).toContain("Generation 2 · HTTP 503");
      expect(html).toContain("Earlier release · Generation 2");
      expect(html).toContain("Recovery unverified");
      expect(yield* denied(rollback.report(first))).toBe(409);
      expect(
        yield* denied(
          earlier.report({
            ...first,
            measuredAt: probe(fresh, 100002).measuredAt,
          }),
        ),
      ).toBe(409);
      const restored = yield* rollback.report(probe(fresh, 100002));
      expect(restored.status).toBe("healthy");
      expect(restored.incidents).toEqual(failed.incidents);
      expect((yield* isolated.get({})).incidents).toEqual([]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("the scoped journal keeps ten incident episodes in one bounded record", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const signer = yield* actor();
      const site = observation(env.STORE, signer, read);
      const current = yield* site.get({});
      yield* TestClock.setTime(101000);
      for (let index = 0; index < 12; index += 1) {
        const measuredAt = 100000 + index * 2;
        yield* site.report({
          ...probe(current, measuredAt),
          result: { kind: "unreachable" },
        });
        yield* site.report(probe(current, measuredAt + 1));
      }
      const view = yield* site.get({});
      expect(
        view.incidents.map(({ first }) => Number(first.measuredAt)),
      ).toEqual([
        100022, 100020, 100018, 100016, 100014, 100012, 100010, 100008, 100006,
        100004,
      ]);
      expect(new Set(view.incidents.map(({ id }) => id)).size).toBe(10);
      expect(
        view.incidents.every(({ recovered }) => recovered !== undefined),
      ).toBe(true);
      expect(values.size).toBe(1);
      let release = deployed;
      const changing = observation(
        {
          ...env.STORE,
          get: (...args) => {
            release = next;
            return env.STORE.get(...args);
          },
        },
        signer,
        () => Effect.succeed(release),
      );
      expect(
        yield* denied(
          changing.report({
            ...probe(current, 100024),
            result: { kind: "unreachable" },
          }),
        ),
      ).toBe(409);
      expect((yield* changing.get({})).incidents).toEqual(view.incidents);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("contention and release changes during a report cannot produce a current healthy reply", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const signer = yield* actor();
      const site = observation(env.STORE, signer, read);
      const race = observation(
        { ...env.STORE, put: () => Promise.resolve(null) },
        signer,
        read,
      );
      let release = deployed;
      const changing = observation(
        {
          ...env.STORE,
          get: (...args) => {
            release = next;
            return env.STORE.get(...args);
          },
        },
        signer,
        () => Effect.succeed(release),
      );
      yield* TestClock.setTime(100001);
      const view = yield* site.get({});
      const failure = yield* site.report(
        yield* Schema.decodeEffect(ObservationInput)({
          ...probe(view),
          result: { kind: "failed", status: 503 },
        }),
      );
      const recovery = probe(view, 100001);
      expect(yield* denied(race.report(recovery))).toBe(409);
      expect(yield* site.get({})).toEqual(failure);
      expect(yield* denied(changing.report(recovery))).toBe(409);
      const current = yield* changing.get({});
      expect(current.reason).toBe("missing");
      expect(current.lastReliable).toEqual(failure.lastReliable);
      expect(current.incidents).toEqual(failure.incidents);
      for (const key of values.keys()) values.set(key, "{}");
      expect(yield* denied(site.get({}))).toBe(503);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an accepted observation returns the new release view when cutover wins during final commit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const signer = yield* actor();
      const site = observation(env.STORE, signer, read);
      yield* TestClock.setTime(100002);
      const view = yield* site.get({});
      const failure = yield* site.report({
        ...probe(view),
        result: { kind: "unreachable" },
      });
      let release = deployed;
      let writes = 0;
      const changing = observation(
        {
          ...env.STORE,
          put: (...args) =>
            env.STORE.put(...args).then((saved) => {
              if (++writes === 1) release = next;
              return saved;
            }),
        },
        signer,
        () => Effect.succeed(release),
      );
      const recovery = probe(view, 100001);
      const accepted = yield* changing.report(recovery);
      expect(writes).toBe(1);
      expect(accepted.generation).toBe(next.generation);
      expect(accepted.current).toBe(next.current);
      expect(accepted.status).toBe("unknown");
      expect(accepted.reason).toBe("missing");
      expect(accepted.report).toBeUndefined();
      expect(accepted.incidents[0]?.id).toBe(failure.incidents[0]?.id);
      expect(accepted.incidents[0]?.recovered).toEqual(accepted.lastReliable);
      expect(accepted.lastReliable?.measuredAt).toBe(recovery.measuredAt);
      expect(accepted.lastReliable?.generation).toBe(deployed.generation);
      expect(yield* Schema.encodeEffect(ObservationView)(accepted)).toEqual(
        accepted,
      );
      expect(yield* changing.get({})).toEqual(accepted);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("revoking an intermediate verifier hides its incident count and a newly trusted report stays visible", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const shared = {
        ...config,
        verifiers: ["user:check", "user:peer"],
        members: [...config.members, { principal: "user:peer", team: "build" }],
      };
      const site = observation(env.STORE, yield* actor("check", shared), read);
      const peer = observation(env.STORE, yield* actor("peer", shared), read);
      yield* TestClock.setTime(100004);
      const view = yield* site.get({});
      const failure = (measuredAt: number) => ({
        ...probe(view, measuredAt),
        result: { kind: "unreachable" } as const,
      });
      const first = yield* site.report(failure(100000));
      yield* peer.report(failure(100001));
      const latest = yield* site.report(failure(100002));
      expect(latest.incidents.map(({ count }) => count)).toEqual([3]);
      const revoked = observation(env.STORE, yield* actor(), read);
      expect((yield* revoked.get({})).incidents).toEqual([]);
      const newFailure = yield* revoked.report(failure(100003));
      expect(newFailure.incidents.map(({ count }) => count)).toEqual([1]);
      expect(newFailure.incidents[0]?.id).not.toBe(first.incidents[0]?.id);
      expect((yield* site.get({})).incidents.map(({ count }) => count)).toEqual(
        [1, 3],
      );
      const recovered = yield* revoked.report(probe(view, 100004));
      expect(recovered.incidents).toHaveLength(1);
      expect(
        (yield* site.get({})).incidents.map(({ recovered: sample }) => sample),
      ).toEqual([recovered.report, recovered.report]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("rotating additional verifiers keep the first report of an open incident", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env } = fixture();
      const names = ["check", "second", "third", "fourth", "fifth"];
      const verifiers = names.map((name) => "user:" + name);
      const shared = {
        ...config,
        verifiers,
        members: [
          ...config.members,
          ...verifiers.map((principal) => ({ principal, team: "build" })),
        ],
      };
      const site = observation(env.STORE, yield* actor("check", shared), read);
      yield* TestClock.setTime(100100);
      const view = yield* site.get({});
      const verifiersByTurn = yield* Effect.forEach(names, (name) =>
        actor(name, shared).pipe(
          Effect.map((signer) => observation(env.STORE, signer, read)),
        ),
      );
      let measuredAt = 100000;
      for (let round = 0; round < 10; round += 1) {
        for (const verifier of verifiersByTurn) {
          yield* verifier.report({
            ...probe(view, measuredAt++),
            result: { kind: "unreachable" },
          });
        }
      }
      const final = yield* site.get({});
      expect(Number(final.report?.measuredAt)).toBe(measuredAt - 1);
      expect(final.incidents).toHaveLength(1);
      expect(Number(final.incidents[0]?.first.measuredAt)).toBe(100000);
      expect(final.incidents[0]?.count).toBe(40);
      const recovery = yield* site.report(probe(view, measuredAt));
      expect(recovery.incidents.map(({ recovered }) => recovered)).toEqual([
        recovery.report,
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("the dashboard, CLI endpoint and MCP share production evidence and permission-aware guidance", async () => {
  const { env, call, send, verified } = fixture();
  const { promote } = await verified("welcome", 0);
  expect((await send(promote)).status).toBe(200);
  env.ACCESS_POLICY = JSON.stringify(config);
  const verifier = await sign("check");
  const get = { name: "get_observation" };
  const reader = () => call("/p/project", get);
  const decode = Schema.decodeUnknownSync(ObservationView, {
    onExcessProperty: "error",
  });
  const decodeMcp = Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: ObservationView }),
    }),
  );
  const mcp = async (params: typeof get, token?: string) =>
    decodeMcp(
      await (
        await call(
          "/p/mcp",
          { jsonrpc: "2.0", id: 2, method: "tools/call", params },
          token,
        )
      ).json(),
    ).result.structuredContent;
  const missing = decode(await (await reader()).json());
  expect(missing).toMatchObject({
    reason: "missing",
    nextAction: "ask-verifier",
    canReport: false,
  });
  expect(await mcp(get)).toEqual(missing);
  expect(await mcp(get, verifier)).toEqual({
    ...missing,
    canReport: true,
    nextAction: "probe",
  });
  expect(await (await call("/p/settings")).text()).toContain(
    "Ask an authorised verifier for a fresh check.",
  );
  const verifierPage = await (
    await call("/p/settings", undefined, verifier)
  ).text();
  expect(verifierPage).toContain("<code>laranja observation probe</code>");
  expect(verifierPage).not.toContain("Ask an authorised verifier");
  const { target, generation, current: expected } = missing;
  const params = {
    name: "report_observation",
    arguments: {
      target,
      generation,
      current: expected,
      measuredAt: Date.now(),
      result: { kind: "failed", status: 503 },
    },
  };
  expect((await call("/p/project", params)).status).toBe(403);
  const measured = await mcp(params, verifier);
  expect(measured.status).toBe("unhealthy");
  expect(measured.incidents).toHaveLength(1);
  expect(decode(await (await reader()).json())).toEqual({
    ...measured,
    canReport: false,
  });
  const page = await (await call("/p/settings")).text();
  expect(page).toContain("HTTP 503");
  expect(page).toContain("user:check");
  const incident = measured.incidents[0];
  if (!incident) throw new Error("Missing measured incident");
  expect(page).toContain("Incident history");
  expect(page).toContain("Current release");
  expect(page).toContain(`href="#incident-${incident.id}"`);
  expect(page).toContain(`id="incident-${incident.id}"`);
  env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
  const revokedView = decode(await (await reader()).json());
  expect(revokedView.reason).toBe("revoked");
  expect(revokedView.nextAction).toBe("ask-verifier");
  expect(revokedView.incidents).toEqual([]);
  expect(revokedView.lastReliable).toBeUndefined();
  const revoked = await (await call("/p/settings")).text();
  expect(revoked).not.toContain("HTTP 503");
  expect(revoked).not.toContain("user:check");
  expect(revoked).not.toContain(incident.id);
});
