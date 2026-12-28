import { Clock, Context, Effect, Schema } from "effect";
import { decodeJwt } from "jose";

import { Policy, type verifier } from "./access.ts";
import {
  InstallationEvidence,
  InstallationPlan,
  InstallationTarget,
} from "./installation.ts";
import type { Store } from "./store.ts";

// Unix seconds, like the signed authentication and assertion times.
const seconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000_000_000, maximum: 9_999_999_999 }),
);
const provider = Schema.String.check(
  Schema.isPattern(/^[a-zA-Z0-9_-]{1,128}$/),
).pipe(Schema.brand("OwnerIdentityProviderId"));
const { issuer, ownerPrincipal } = InstallationEvidence.fields.access.fields;
export const OwnerReservation = Schema.Struct({
  target: InstallationTarget,
  plan: InstallationPlan,
  issuer,
  audience: Policy.fields.audience,
  provider,
  ownerPrincipal,
  openedAt: seconds.pipe(Schema.brand("OwnerInvitationStart")),
  expiresAt: seconds.pipe(Schema.brand("OwnerInvitationExpiry")),
}).check(Schema.makeFilter(({ openedAt, expiresAt }) => openedAt < expiresAt));

const authenticatedAt = seconds.pipe(Schema.brand("OwnerAuthenticationTime"));
const boundAt = seconds.pipe(Schema.brand("OwnerBindingTime"));
const fresh = (
  reservation: typeof OwnerReservation.Type,
  signIn: typeof authenticatedAt.Type,
  now: typeof boundAt.Type,
) =>
  signIn > reservation.openedAt &&
  signIn <= now &&
  now - signIn < 300 &&
  now < reservation.expiresAt;

export const OwnerRecord = Schema.Union([
  Schema.Struct({
    reservation: OwnerReservation,
    state: Schema.Literal("pending"),
  }),
  Schema.Struct({
    reservation: OwnerReservation,
    state: Schema.Literal("claimed"),
    authenticatedAt,
    boundAt,
  }).check(
    Schema.makeFilter((value) =>
      fresh(value.reservation, value.authenticatedAt, value.boundAt),
    ),
  ),
]);
const codec = Schema.fromJsonString(OwnerRecord);
const maxRecordBytes = 4096;
const strict = { onExcessProperty: "error" } as const;
const matches = Schema.toEquivalence(OwnerReservation);

// Synthetic signed evidence contract. A new assertion alone does not prove
// a new human sign-in. Never substitute unsigned request headers.
const claims = Schema.Struct({
  email: InstallationTarget.fields.owner,
  email_verified: Schema.Literal(true),
  identity_provider_id: provider,
  auth_time: authenticatedAt,
  iat: seconds,
  exp: seconds,
  aud: Schema.Tuple([Policy.fields.audience]),
  common_name: Schema.optionalKey(Schema.Never),
  service_token_status: Schema.optionalKey(Schema.Never),
});

export class OwnerClaimError extends Schema.TaggedError<OwnerClaimError>()(
  "OwnerClaimError",
  { reason: Schema.Literals(["unavailable", "conflict", "denied"]) },
) {}
const unavailable = () => OwnerClaimError.make({ reason: "unavailable" });
const conflict = () => OwnerClaimError.make({ reason: "conflict" });
const denied = () => OwnerClaimError.make({ reason: "denied" });

// The installer owns this dedicated store and the independent reservation.
// The workload has no access to the store. Only the installer seeds pending.
export class OwnerControl extends Context.Service<
  OwnerControl,
  {
    readonly reservation: typeof OwnerReservation.Encoded;
    readonly store: Store;
    readonly verify: ReturnType<typeof verifier>;
  }
>()("laranja/hosts/OwnerControl") {}
export const firstOwnerKey = "installation/first-owner/v1";

const read = Effect.fnUntraced(function* () {
  const control = yield* OwnerControl;
  const expected = yield* Schema.decodeEffect(OwnerReservation)(
    control.reservation,
    strict,
  ).pipe(Effect.mapError(unavailable));
  const object = yield* Effect.tryPromise({
    try: () => control.store.get(firstOwnerKey),
    catch: unavailable,
  });
  if (!object?.etag || object.size > maxRecordBytes)
    return yield* unavailable();
  const bytes = yield* Effect.tryPromise({
    try: () => object.text(),
    catch: unavailable,
  });
  const saved = yield* Schema.decodeEffect(codec)(bytes, strict).pipe(
    Effect.mapError(unavailable),
  );
  if (!matches(expected, saved.reservation)) return yield* conflict();
  return { saved, etag: object.etag, control };
});

export const firstOwnerStatus = Effect.gen(function* () {
  const { saved } = yield* read();
  if (saved.state === "pending") {
    const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
    if (now < saved.reservation.openedAt || now >= saved.reservation.expiresAt)
      return yield* denied();
  }
  return saved.state;
});

const authenticate = Effect.fnUntraced(function* (
  request: Request,
  reservation: typeof OwnerReservation.Type,
  verify: ReturnType<typeof verifier>,
) {
  const header = "Cf-Access-Jwt-Assertion";
  const token = request.headers.get(header);
  if (
    !token ||
    token.includes(",") ||
    !request.url.startsWith("https://" + reservation.target.host + "/")
  )
    return yield* denied();
  const policy = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))({
    issuer: reservation.issuer,
    audience: reservation.audience,
    members: [],
    grants: [],
  }).pipe(Effect.mapError(unavailable));
  const actor = yield* verify(
    policy,
    new Request(request.url, { headers: { [header]: token } }),
  ).pipe(Effect.mapError(denied));
  if (actor.principal !== reservation.ownerPrincipal) return yield* denied();
  // Decode only the exact immutable assertion just verified at the origin.
  const payload = yield* Effect.try({
    try: () => decodeJwt(token),
    catch: denied,
  });
  const proof = yield* Schema.decodeUnknownEffect(claims)(payload).pipe(
    Effect.mapError(denied),
  );
  if (
    proof.email !== reservation.target.owner ||
    proof.identity_provider_id !== reservation.provider ||
    proof.auth_time > proof.iat
  )
    return yield* denied();
  return proof;
});

export const claimFirstOwner = Effect.fn("installation.claimFirstOwner")(
  function* (request: Request) {
    const { saved, etag, control } = yield* read();
    if (saved.state !== "pending") return yield* conflict();
    const { reservation } = saved;
    const proof = yield* authenticate(request, reservation, control.verify);
    const now = yield* Schema.decodeEffect(boundAt)(
      Math.floor((yield* Clock.currentTimeMillis) / 1000),
    ).pipe(Effect.mapError(unavailable));
    if (
      proof.exp <= now ||
      proof.iat > now ||
      !fresh(reservation, proof.auth_time, now)
    )
      return yield* denied();
    const claimed = {
      reservation,
      state: "claimed",
      authenticatedAt: proof.auth_time,
      boundAt: now,
    } as const;
    const bytes = yield* Schema.encodeEffect(codec)(claimed).pipe(
      Effect.mapError(unavailable),
    );
    if (new TextEncoder().encode(bytes).length > maxRecordBytes)
      return yield* unavailable();
    const result = yield* Effect.tryPromise({
      try: () =>
        control.store.put(firstOwnerKey, bytes, {
          onlyIf: { etagMatches: etag },
        }),
      catch: unavailable,
    });
    if (result === null) return yield* conflict();
    if (typeof result !== "object") return yield* unavailable();
    const confirmed = yield* read();
    if (!Schema.toEquivalence(OwnerRecord)(claimed, confirmed.saved))
      return yield* unavailable();
    return confirmed.saved.state;
  },
);
