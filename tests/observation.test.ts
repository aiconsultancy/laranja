import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { hash } from "../src/hosts/import-site.ts";
import {
  observation,
  ObservationInput,
  ObservationQuery,
  ObservationView,
} from "../src/hosts/observation.ts";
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
    current,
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
      expect((yield* site.get({})).reason).toBe("missing");
      yield* TestClock.setTime(100001);
      const input = probe(yield* site.get({}));
      const view = yield* site.report(input);
      expect(view.status).toBe("healthy");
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
      expect(expired.report).toBeUndefined();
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
        (yield* observation(env.STORE, yield* actor(), () =>
          Effect.succeed(initialState),
        ).get({})).reason,
      ).toBe("not-deployed");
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
        [0, { kind: "failed", status: 503 }, "failed", "check-route"],
        [
          1,
          { kind: "served", digest: hash("wrong") },
          "mismatch",
          "check-release",
        ],
        [2, { kind: "unreachable" }, "unknown", "check-route"],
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
      expect(invalid.report).toBeUndefined();
      for (const recipient of [other, advanced]) {
        expect((yield* recipient.get({})).reason).toBe("missing");
        expect(yield* denied(recipient.report(input))).toBe(409);
      }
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
          put: (...args) => {
            release = next;
            return env.STORE.put(...args);
          },
        },
        signer,
        () => Effect.succeed(release),
      );
      yield* TestClock.setTime(100001);
      const input = probe(yield* site.get({}));
      expect(yield* denied(race.report(input))).toBe(409);
      expect(yield* denied(changing.report(input))).toBe(409);
      expect((yield* changing.get({})).reason).toBe("missing");
      for (const key of values.keys()) values.set(key, "{}");
      expect(yield* denied(site.get({}))).toBe(503);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("the authorised MCP verifier and production readers share the same measured failure until revocation", async () => {
  const { env, call, send, verified } = fixture();
  const { promote } = await verified("welcome", 0);
  expect((await send(promote)).status).toBe(200);
  env.ACCESS_POLICY = JSON.stringify(config);
  const reader = () => call("/p/project", { name: "get_observation" });
  const decode = Schema.decodeUnknownSync(ObservationView, {
    onExcessProperty: "error",
  });
  const {
    target,
    generation,
    current: expected,
  } = decode(await (await reader()).json());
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
  const reply = await call(
    "/p/mcp",
    { jsonrpc: "2.0", id: 2, method: "tools/call", params },
    await sign("check"),
  );
  const body = Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: ObservationView }),
    }),
  )(await reply.json());
  const measured = body.result.structuredContent;
  expect(measured.status).toBe("failed");
  expect(decode(await (await reader()).json())).toEqual({
    ...measured,
    canReport: false,
  });
  const page = await (await call("/p/settings")).text();
  expect(page).toContain("HTTP 503");
  expect(page).toContain("user:check");
  env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
  expect(decode(await (await reader()).json()).reason).toBe("revoked");
  const revoked = await (await call("/p/settings")).text();
  expect(revoked).not.toContain("HTTP 503");
  expect(revoked).not.toContain("user:check");
});
