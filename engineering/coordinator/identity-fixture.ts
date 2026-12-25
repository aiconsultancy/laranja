import { Clock, Effect, Schema } from "effect";
import { exportJWK, generateKeyPair, SignJWT, type JWTPayload } from "jose";

import { Principal } from "../../src/hosts/access.ts";

export const fixtureIssuer = "https://coordinator-trial.cloudflareaccess.com";

export const identities = Effect.fnUntraced(function* (
  kid: string = "coordinator-trial",
) {
  const { privateKey, publicKey } = yield* Effect.promise(() =>
    generateKeyPair("RS256"),
  );
  const key = yield* Effect.promise(() => exportJWK(publicKey));
  const issuer = fixtureIssuer;
  const audience = "a".repeat(64);
  const jwks = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )({
    keys: [{ ...key, kid }],
  });
  const token = Effect.fnUntraced(function* (
    principal: string,
    claims: JWTPayload = {},
  ) {
    const id = yield* Schema.decodeEffect(Principal)(principal);
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    const identity = id.startsWith("service:")
      ? { sub: "", common_name: id.slice("service:".length) }
      : { sub: id.slice("user:".length), email: "human@example.org" };
    return yield* Effect.promise(() =>
      new SignJWT({
        type: "app",
        iss: issuer,
        aud: [audience],
        iat: now,
        exp: now + 3600,
        ...identity,
        ...claims,
      })
        .setProtectedHeader({ alg: "RS256", kid })
        .sign(privateKey),
    );
  });
  return { issuer, audience, jwks, token };
});
