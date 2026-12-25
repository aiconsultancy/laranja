import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { Policy, Principal, verifier } from "../../src/hosts/access.ts";
import { fixtureIssuer, identities } from "./identity-fixture.ts";
import { AccessExpiry, authenticatedActor } from "./identity.ts";

const request = (token?: string) => {
  const headers = new Headers({
    "Cf-Access-Authenticated-User-Email": "unverified@example.org",
  });
  if (token !== undefined) headers.set("Cf-Access-Jwt-Assertion", token);
  return new Request("https://coordinator.example.org", { headers });
};

const access = (certs: () => Response) =>
  verifier({
    cooldownDuration: 0,
    [customFetch]: (url, options) => {
      expect(url).toBe(fixtureIssuer + "/cdn-cgi/access/certs");
      expect(options.method).toBe("GET");
      return Promise.resolve(certs());
    },
  });

const policyFor = (
  fixture: Pick<typeof Policy.Encoded, "issuer" | "audience">,
) =>
  Schema.decodeEffect(Policy)({
    issuer: fixture.issuer,
    audience: fixture.audience,
    members: [],
    grants: [],
  });

test("resolve signed human and distinct service principals with the signed expiry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* identities();
      const policy = yield* policyFor(fixture);
      const verify = access(() => new Response(fixture.jwks));
      const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 3600;
      for (const id of [
        "user:owner",
        "service:bot.access",
        "service:other.access",
      ]) {
        const token = yield* fixture.token(id, { exp });
        const { principal, expires } = yield* authenticatedActor(
          policy,
          request(token),
          verify,
        );
        const identity = { principal, expires };
        const expected = {
          principal: Principal.make(id),
          expires: AccessExpiry.make(exp * 1000),
        } satisfies typeof identity;
        expect(identity).toEqual(expected);
      }
    }),
  ));

test("deny missing, invalid and ambiguous assertions", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const fixture = yield* identities();
      const policy = yield* policyFor(fixture);
      const verify = access(() => new Response(fixture.jwks));
      const impostor = yield* identities();
      const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
      const owner = yield* fixture.token("user:owner");
      const assertions = [
        undefined,
        "malformed",
        owner + ", " + owner,
        yield* impostor.token("user:owner"),
        yield* fixture.token("user:owner", { aud: ["b".repeat(64)] }),
        yield* fixture.token("user:owner", {
          iss: "https://other.cloudflareaccess.com",
        }),
        yield* fixture.token("user:owner", { iat: now - 60, exp: now - 30 }),
        yield* fixture.token("user:owner", { iat: now + 60 }),
        yield* fixture.token("user:owner", { common_name: "bot.access" }),
        yield* fixture.token("service:bot.access", {
          email: "human@example.org",
        }),
        yield* fixture.token("service:bot.access", { email: false }),
        yield* fixture.token("service:bot.access", { email: "" }),
        yield* fixture.token("user:owner", { common_name: "" }),
        yield* fixture.token("user:owner", { exp: Number.MAX_SAFE_INTEGER }),
      ];
      for (const token of assertions) {
        const response = yield* Effect.flip(
          authenticatedActor(policy, request(token), verify),
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    }),
  ));

test("cached Access keys rotate with the issuer and unavailable certificates fail closed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* identities();
      const next = yield* identities("next");
      const policy = yield* policyFor(first);
      const oldRequest = request(yield* first.token("user:owner"));
      const newRequest = request(yield* next.token("service:bot.access"));
      let current: string | undefined = first.jwks;
      let reads = 0;
      const verify = access(() => {
        reads++;
        return current === undefined
          ? new Response(null, { status: 503 })
          : new Response(current);
      });
      const check = (input: Request) =>
        authenticatedActor(policy, input, verify);
      expect((yield* check(oldRequest)).principal).toBe(
        Principal.make("user:owner"),
      );
      expect((yield* check(oldRequest)).principal).toBe(
        Principal.make("user:owner"),
      );
      expect(reads).toBe(1);
      current = undefined;
      expect((yield* Effect.flip(check(newRequest))).status).toBe(403);
      current = next.jwks;
      expect((yield* check(newRequest)).principal).toBe(
        Principal.make("service:bot.access"),
      );
      expect((yield* Effect.flip(check(oldRequest))).status).toBe(403);
    }),
  ));
