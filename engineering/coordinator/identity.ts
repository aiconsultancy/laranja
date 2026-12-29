import { Clock, Effect, Schema } from "effect";
import { decodeJwt } from "jose";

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

// Reuse the gateway’s issuer-scoped remote key cache across commands.
const liveAccess = verifier();
const assertion = "Cf-Access-Jwt-Assertion";
const denied = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });

export const authenticatedActor = Effect.fnUntraced(function* (
  policy: typeof Policy.Type,
  request: Request,
  verify: typeof liveAccess = liveAccess,
) {
  const token = request.headers.get(assertion);
  if (!token || token.includes(",")) return yield* Effect.fail(denied());

  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(denied));
  const { principal, allowed, sessionActiveAt } = yield* verify(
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
  return { principal, expires, allowed, sessionActiveAt };
});
