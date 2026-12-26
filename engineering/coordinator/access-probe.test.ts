import { expect, test } from "bun:test";

import { Effect } from "effect";

import { initialState } from "../../src/release/index.ts";
import probe from "./access-probe.ts";
import { identities } from "./identity-fixture.ts";
import { withRuntime } from "./runtime.ts";
import {
  access,
  human,
  observer,
  scope as signedScope,
} from "./signed-fixture.ts";

const origin = "https://site.example.org";
const path = "/p/coordinator-check";
const scope = "example/site/production";
const assertion = "Cf-Access-Jwt-Assertion";
const request = (url = origin + path, method = "GET", token = "signed") =>
  new Request(url, {
    method,
    headers: {
      [assertion]: token,
      "X-Laranja-Epoch": "12",
      Cookie: "irrelevant",
      Authorization: "irrelevant",
    },
  });

const run = (...args: Parameters<typeof probe.fetch>) =>
  Effect.promise(() => probe.fetch(...args));
function fixture(reply: () => Promise<Response>) {
  const calls: { name: string; input: Request }[] = [];
  const env = {
    SITE_ORIGIN: origin,
    ENVIRONMENT_SCOPE: scope,
    ENVIRONMENTS: {
      getByName: (name: string) => ({
        fetch(input: Request) {
          calls.push({ name, input });
          return reply();
        },
      }),
    },
  };
  return { calls, env };
}

test("forwards only the assertion to fixed signed status and discloses no state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json(initialState)),
      );
      const response = yield* run(request(), env);
      expect(response.status).toBe(204);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(yield* Effect.promise(() => response.text())).toBe("");
      expect(calls).toHaveLength(1);
      const call = calls.at(0);
      expect(call?.name).toBe(scope);
      expect(call?.input.url).toBe("https://coordinator.invalid/_status");
      expect(call?.input.method).toBe("POST");
      expect(call?.input.body).toBeNull();
      expect(call && [...call.input.headers]).toEqual([
        [assertion.toLowerCase(), "signed"],
      ]);
    }),
  ));

test("rejects alternate routes, commands, malformed assertions and configuration before dispatch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { calls, env } = fixture(() =>
        Promise.resolve(Response.json(initialState)),
      );
      for (const invalid of [
        request(origin + "/_handover"),
        request(origin + path + "?scope=elsewhere"),
        request("https://other.example.org" + path),
        request(undefined, "POST"),
        request(undefined, "GET", ""),
        request(undefined, "GET", "one,two"),
      ]) {
        expect((yield* run(invalid, env)).ok).toBe(false);
      }
      for (const bad of [
        { SITE_ORIGIN: "http://site.example.org" },
        { ENVIRONMENT_SCOPE: "example/site/preview" },
      ]) {
        expect((yield* run(request(), { ...env, ...bad })).status).toBe(503);
      }
      expect(calls).toHaveLength(0);
    }),
  ));

test("only signed status success yields a pass and denials stay distinct from outages", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const denied = fixture(() =>
        Promise.resolve(new Response("private", { status: 403 })),
      );
      const refusal = yield* run(request(), denied.env);
      expect(refusal.status).toBe(403);
      expect(yield* Effect.promise(() => refusal.text())).toBe("");
      for (const result of [
        () => Promise.resolve(new Response(null, { status: 503 })),
        () => Promise.resolve(Response.redirect(origin)),
        () => Promise.resolve(Response.json({})),
        () => Promise.resolve(Response.json({ ...initialState, extra: true })),
        () =>
          Promise.resolve(
            Response.json({
              ...initialState,
              generation: 1,
              current: "a".repeat(64),
            }),
          ),
        () => Promise.reject(new Error("offline")),
      ]) {
        const { env } = fixture(result);
        expect((yield* run(request(), env)).status).toBe(503);
      }
    }),
  ));

test(
  "signed pre-import status distinguishes an operator from the observer and rechecks revocation",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const { rules, configure } = yield* access(host, keys);
              const scoped = {
                ...rules,
                policy: {
                  ...rules.policy,
                  changeScope: { organizationId: "example", projectId: "app" },
                },
              };
              yield* configure(scoped);
              const dispatch = Effect.runPromiseWith(
                yield* Effect.context<never>(),
              );
              const env = {
                SITE_ORIGIN: origin,
                ENVIRONMENT_SCOPE: signedScope,
                ENVIRONMENTS: {
                  getByName: (name: string) => ({
                    fetch: (input: Request) => {
                      expect(name).toBe(signedScope);
                      return dispatch(host.request(signedScope, input));
                    },
                  }),
                },
              };
              const operator = request(
                undefined,
                "GET",
                yield* keys.token(human),
              );
              expect((yield* run(operator, env)).status).toBe(204);
              expect(
                (yield* run(
                  request(undefined, "GET", yield* keys.token(observer)),
                  env,
                )).status,
              ).toBe(403);
              yield* configure({ ...scoped, revoked: [human] });
              expect((yield* run(operator, env)).status).toBe(403);
            }),
          keys.jwks,
          signedScope,
        );
      }),
    ),
  30000,
);
