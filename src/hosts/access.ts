import { Clock, Context, DateTime, Effect, Schema } from "effect";
import {
  createRemoteJWKSet,
  errors,
  jwtVerify,
  type RemoteJWKSetOptions,
  type JWTPayload,
} from "jose";

import { ChangeScope } from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import type { WireCommand } from "./release.ts";

export { Principal } from "../release/index.ts";

const Team = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
).pipe(Schema.brand("TeamId"));
export const Role = Schema.Literals(["Viewer", "Developer", "Admin"]);
const Grant = Schema.Struct({
  team: Team,
  preview: Schema.NullOr(Role),
  production: Schema.NullOr(Role),
});
export const Policy = Schema.Struct({
  issuer: Schema.String.check(
    Schema.isPattern(/^https:\/\/[a-z0-9-]+\.cloudflareaccess\.com$/),
  ).pipe(Schema.brand("AccessIssuer")),
  audience: Schema.String.check(Schema.isPattern(/^[0-9a-f]{64}$/)).pipe(
    Schema.brand("AccessAudience"),
  ),
  changeScope: Schema.optionalKey(ChangeScope),
  runner: Schema.optionalKey(Principal),
  verifiers: Principal.pipe(Schema.Array, Schema.optionalKey),
  members: Schema.Array(Schema.Struct({ principal: Principal, team: Team })),
  grants: Schema.Array(Grant),
}).check(
  Schema.makeFilter(
    (p) => new Set(p.grants.map((g) => g.team)).size === p.grants.length,
  ),
);

type Action = (typeof WireCommand.Type)["action"] | "read";
function allows(grant: typeof Grant.Type, action: Action) {
  switch (action) {
    case "register":
    case "read":
      return grant.preview !== null;
    case "lookup":
    case "record":
    case "preview":
      return grant.preview === "Developer" || grant.preview === "Admin";
    case "status":
      return grant.production !== null;
    case "promote":
      return grant.production === "Admin" && grant.preview !== null;
    case "rollback":
      return grant.production === "Admin";
  }
}

function identity(p: JWTPayload) {
  if (p["type"] !== "app") return;
  const service = p["common_name"];
  if (p.sub === "" && typeof service === "string" && !p["email"])
    return "service:" + service;
  if (
    typeof p.sub === "string" &&
    p.sub &&
    typeof p["email"] === "string" &&
    p["email"] &&
    !service &&
    !p["service_token_status"]
  )
    return "user:" + p.sub;
  return;
}

export function grantsFor(
  policy: typeof Policy.Type,
  id: typeof Principal.Type,
) {
  return policy.grants.filter((g) =>
    policy.members.some((m) => m.principal === id && m.team === g.team),
  );
}

// The caller authenticates the principal. These checks only evaluate policy.
export function changeAuthority(
  policy: typeof Policy.Type,
  principal: typeof Principal.Type,
) {
  const reviewer = (id: typeof Principal.Type) =>
    policy.runner !== id && !policy.verifiers?.includes(id);
  return {
    principal,
    changeScope: policy.changeScope,
    issuer: policy.issuer,
    audience: policy.audience,
    canApproveChange: (id: typeof Principal.Type) =>
      reviewer(id) && grantsFor(policy, id).some((g) => g.preview === "Admin"),
    canSelectChange: (id: typeof Principal.Type) =>
      reviewer(id) && grantsFor(policy, id).some((g) => allows(g, "preview")),
    canVerify: (id: typeof Principal.Type) => {
      if (!policy.verifiers?.includes(id)) return false;
      const grants = grantsFor(policy, id);
      return (
        grants.some((g) => allows(g, "register")) &&
        !grants.some((g) => g.production === "Admin")
      );
    },
  };
}

const denied = () =>
  new Response(null, { status: 403, headers: { "Cache-Control": "no-store" } });
// A future nbf can stop jose before it validates exp.
function validWindow({ iat, exp, nbf }: JWTPayload) {
  return (
    typeof iat === "number" &&
    typeof exp === "number" &&
    Number.isFinite(iat) &&
    Number.isFinite(exp) &&
    iat < exp &&
    (nbf === undefined || (Number.isFinite(nbf) && nbf < exp))
  );
}

// jose checks the signature, issuer, audience and required claims before
// these two time refusals. The promise mapper never performs journal I/O.
function verifiedTimeRefusal(error: unknown) {
  return (
    ((error instanceof errors.JWTExpired && error.claim === "exp") ||
      (error instanceof errors.JWTClaimValidationFailed &&
        error.claim === "nbf" &&
        error.reason === "check_failed")) &&
    validWindow(error.payload) &&
    Schema.is(Principal)(identity(error.payload))
  );
}

// jose owns its signing-key lookup and may share it with another caller.
// A private recovery reader must retain its lease until verification settles.
export const JoinAccessVerification = Context.Reference<boolean>(
  "laranja/hosts/JoinAccessVerification",
  { defaultValue: () => false },
);

const awaitVerification = <A, E>(verify: Effect.Effect<A, E>) =>
  Effect.flatMap(JoinAccessVerification, (join) =>
    join ? Effect.uninterruptible(verify) : verify,
  );

export const verifier = (
  options: RemoteJWKSetOptions = {},
  time: "system" | "tracked" = "system",
) => {
  let cached:
    | {
        issuer: typeof Policy.Type.issuer;
        keys: ReturnType<typeof createRemoteJWKSet>;
      }
    | undefined;
  return Effect.fn("gateway.authorize")(function* (
    raw: string,
    request: Request,
    onVerifiedTime?: (sampledMillis: number, checkedMillis: number) => void,
  ) {
    if (onVerifiedTime && time !== "tracked")
      return yield* Effect.fail(denied());
    const token = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!token || token.length > 16384) return yield* Effect.fail(denied());
    const policy = yield* Schema.decodeEffect(Schema.fromJsonString(Policy))(
      raw,
      { onExcessProperty: "error" },
    ).pipe(Effect.mapError(denied));
    const { issuer, audience } = policy;
    if (cached?.issuer !== issuer)
      cached = {
        issuer,
        keys: createRemoteJWKSet(
          new URL("/cdn-cgi/access/certs", issuer),
          options,
        ),
      };
    const { keys } = cached;
    // Recovery must observe the exact JWT validation instant, including a
    // backwards jump during key retrieval. All ordinary callers use jose's
    // system clock. Tracked callers also check the session at commit.
    const sampled =
      time === "tracked" ? yield* Clock.currentTimeMillis : undefined;
    // Attest both samples in memory, including on a verified refusal.
    // Enrolment permits exactly these two effectful millisecond reads
    // for a signed decision. Extra wall reads stop its operator.
    // Only the operator can persist them after verification returns.
    const verifiedTimes = Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      if (sampled !== undefined) onVerifiedTime?.(sampled, now);
      return now;
    });
    const { payload } = yield* Effect.tryPromise({
      try: () =>
        jwtVerify(token, keys, {
          issuer,
          audience,
          algorithms: ["RS256"],
          requiredClaims: ["exp", "iat", "sub"],
          ...(sampled === undefined
            ? {}
            : {
                currentDate: DateTime.toDateUtc(DateTime.makeUnsafe(sampled)),
              }),
        }),
      catch: (error) =>
        onVerifiedTime !== undefined && verifiedTimeRefusal(error),
    }).pipe(
      awaitVerification,
      Effect.tapError((verified) => (verified ? verifiedTimes : Effect.void)),
      Effect.mapError(denied),
    );
    const who = yield* Schema.decodeUnknownEffect(Principal)(
      identity(payload),
    ).pipe(Effect.mapError(denied));
    if (onVerifiedTime && !validWindow(payload))
      return yield* Effect.fail(denied());
    const now = yield* verifiedTimes;
    if (payload.iat === undefined || payload.iat > now / 1000)
      return yield* Effect.fail(denied());
    const authority = changeAuthority(policy, who);
    const grants = grantsFor(policy, who);
    return {
      ...authority,
      requestOrigin: new URL(request.url).origin,
      sessionActiveAt: (milliseconds: number) =>
        payload.iat !== undefined &&
        payload.exp !== undefined &&
        Math.max(payload.iat, payload.nbf ?? payload.iat) <=
          milliseconds / 1000 &&
        milliseconds / 1000 < payload.exp,
      controller:
        policy.runner === who &&
        who.startsWith("service:") &&
        grants.length === 0,
      operator:
        policy.runner !== undefined && grants.some((g) => allows(g, "promote")),
      canObserve: (id: typeof Principal.Type) =>
        authority.canVerify(id) &&
        grantsFor(policy, id).some((g) => allows(g, "status")),
      allowed: (action: Action) =>
        action === "register"
          ? authority.canVerify(who)
          : grants.some((g) => allows(g, action)),
    };
  });
};
