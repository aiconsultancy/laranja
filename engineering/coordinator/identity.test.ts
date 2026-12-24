import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Policy, Principal } from "../../src/hosts/access.ts";
import { identities } from "./identity-fixture.ts";
import { AccessExpiry, authenticate } from "./identity.ts";

const request = (token?: string) => {
  const headers = new Headers({
    "Cf-Access-Authenticated-User-Email": "unverified@example.org",
  });
  if (token !== undefined) headers.set("Cf-Access-Jwt-Assertion", token);
  return new Request("https://coordinator.example.org", { headers });
};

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
      const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 3600;
      for (const id of [
        "user:owner",
        "service:bot.access",
        "service:other.access",
      ]) {
        const token = yield* fixture.token(id, { exp });
        const identity = yield* authenticate(
          policy,
          request(token),
          fixture.jwks,
        );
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
          authenticate(policy, request(token), fixture.jwks),
        );
        expect(response.status).toBe(403);
        expect(response.headers.get("Cache-Control")).toBe("no-store");
      }
    }),
  ));
