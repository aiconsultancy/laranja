import { Clock, Effect, Schema } from "effect";
import { customFetch, decodeJwt } from "jose";

import { Policy, verifier } from "../../src/hosts/access.ts";

export const AccessExpiry = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("AccessExpiry"),
);

const Claims = Schema.Struct({
  exp: Schema.Finite,
  iat: Schema.Finite,
  email: Schema.optionalKey(Schema.NonEmptyString),
  common_name: Schema.optionalKey(Schema.NonEmptyString),
});

const assertion = "Cf-Access-Jwt-Assertion";
const denied = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

export const authenticatedActor = Effect.fnUntraced(function* (
  policy: typeof Policy.Type,
  request: Request,
  jwks: string,
) {
  const token = request.headers.get(assertion);
  if (!token || token.includes(",")) return yield* Effect.fail(denied());

  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(denied));
  const certs = new URL("/cdn-cgi/access/certs", policy.issuer).href;
  // The local workerd harness pins this key set in the worker binding.
  const verify = verifier({
    [customFetch]: (url) =>
      Promise.resolve(
        url === certs
          ? new Response(jwks)
          : new Response(null, { status: 404 }),
      ),
  });
  const { principal, allowed } = yield* verify(
    raw,
    new Request(request.url, { headers: { [assertion]: token } }),
  );
  // Read expiry from the same immutable token after signature verification.
  const payload = yield* Effect.try({
    try: () => decodeJwt(token),
    catch: denied,
  });
  const claims = yield* Schema.decodeUnknownEffect(Claims)(payload).pipe(
    Effect.mapError(denied),
  );
  const expires = yield* Schema.decodeEffect(AccessExpiry)(
    claims.exp * 1000,
  ).pipe(Effect.mapError(denied));
  if (expires <= (yield* Clock.currentTimeMillis))
    return yield* Effect.fail(denied());
  return { principal, expires, allowed };
});

export const authenticate = Effect.fnUntraced(function* (
  policy: typeof Policy.Type,
  request: Request,
  jwks: string,
) {
  const { principal, expires } = yield* authenticatedActor(
    policy,
    request,
    jwks,
  );
  return { principal, expires };
});
