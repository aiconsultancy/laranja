import { Clock, Context, Effect, Option, Schema } from "effect";
import { decodeJwt } from "jose";

import { Policy, type verifier } from "./access.ts";
import {
  installedOwner,
  InstallationApplication,
  InstallationEvidence,
  InstallationPlan,
  InstallationTarget,
} from "./installation.ts";
import type { Store } from "./store.ts";

// Unix seconds, like the signed authentication and assertion times.
const seconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000_000_000, maximum: 9_999_999_999 }),
);
export const InvitationWatermark = seconds.pipe(
  Schema.brand("InvitationWatermark"),
);
const { provider } = InstallationApplication.fields;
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
const validUntil = (
  reservation: typeof OwnerReservation.Type,
  signIn: typeof authenticatedAt.Type,
) => Math.min(reservation.expiresAt, signIn + 300);
const fresh = (
  reservation: typeof OwnerReservation.Type,
  signIn: typeof authenticatedAt.Type,
  now: typeof boundAt.Type,
) =>
  signIn > reservation.openedAt &&
  signIn <= now &&
  now < validUntil(reservation, signIn);

export const ClaimedOwnerRecord = Schema.Struct({
  reservation: OwnerReservation,
  state: Schema.Literal("claimed"),
  authenticatedAt,
  boundAt,
}).check(
  Schema.makeFilter((value) =>
    fresh(value.reservation, value.authenticatedAt, value.boundAt),
  ),
);
export const OwnerRecord = Schema.Union([
  Schema.Struct({
    reservation: OwnerReservation,
    state: Schema.Literal("pending"),
  }),
  Schema.Struct({
    reservation: OwnerReservation,
    state: Schema.Literal("revoked"),
  }),
  ClaimedOwnerRecord,
]);
const codec = Schema.fromJsonString(OwnerRecord);
const maxRecordBytes = 4096;
const withinRecordLimit = (bytes: string) =>
  new TextEncoder().encode(bytes).length <= maxRecordBytes;
const encodeRecord = Schema.encodeOption(codec);

// Pending and revoked have the same encoded size. A claim adds two
// ten-digit Unix seconds. Reserve that space before accepting a new seed.
export const InstallableOwnerRecord = OwnerRecord.check(
  Schema.makeFilter((record) => {
    if (!Option.exists(encodeRecord(record), withinRecordLimit)) return false;
    if (record.state !== "pending") return true;
    const { reservation } = record;
    const last = reservation.expiresAt - 1;
    if (last <= reservation.openedAt) return false;
    return Option.exists(
      encodeRecord({
        state: "claimed",
        reservation,
        authenticatedAt: authenticatedAt.make(last),
        boundAt: boundAt.make(last),
      }),
      withinRecordLimit,
    );
  }),
);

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
  nbf: Schema.optionalKey(seconds),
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

type Advance = (observed: number) => unknown;

// Operator-owned, shared across processes for this installation. Atomically
// retain and return the greatest observed Unix second, including after restart.
// Hold the installation lock through synchronous dispatch, never through
// remote completion. Refuse entry during an installation freeze, quarantine
// or loss of operator admission, even after the journal reports completion.
// Run once or fail before entry. Each advance is durable
// before returning even on a later throw. Never retry the callback or reset
// missing or uncertain state.
export class InvitationTime extends Context.Service<
  InvitationTime,
  { readonly exclusive: <A>(run: (advance: Advance) => A) => A }
>()("laranja/hosts/InvitationTime") {}

const isSecond = Schema.is(seconds);
function observe(advance: Advance, milliseconds: number) {
  const now = Math.floor(milliseconds / 1000);
  if (!isSecond(now)) return unavailable();
  const maximum = advance(now);
  if (!isSecond(maximum) || maximum < now) return unavailable();
  return maximum > now ? denied() : now;
}

const trustedMillis = Effect.gen(function* () {
  const time = yield* InvitationTime;
  const clock = yield* Clock.Clock;
  const result = yield* Effect.try({
    try: () =>
      time.exclusive((advance) => {
        const sample = clock.currentTimeMillisUnsafe();
        const observed = observe(advance, sample);
        return typeof observed === "number" ? sample : observed;
      }),
    catch: unavailable,
  });
  return typeof result === "number" ? result : yield* result;
});

const trustedNow = Effect.map(trustedMillis, (ms) => Math.floor(ms / 1000));

// Finish preparation, then call guard once at the actual submission point.
// If false, return undefined without writing. If true, immediately submit
// exactly once before returning. No deferred submission or internal
// retry. Only the result can be asynchronous. A generic Store does not
// guarantee this, so the operator must supply a dedicated adapter.
// Resolve only on confirmed application or a failed ETag precondition.
// Reject transport errors, unexpected responses and ambiguous outcomes.
interface InvitationStore extends Pick<Store, "get"> {
  submitNow(
    key: string,
    value: string,
    etag: string,
    guard: () => boolean,
  ): { readonly completion: Promise<"applied" | "conflict"> } | undefined;
}

// The installer owns this dedicated store and the independent reservation.
// The workload has no access to the store. Only the installer seeds pending.
export class OwnerControl extends Context.Service<
  OwnerControl,
  {
    readonly reservation: typeof OwnerReservation.Encoded;
    readonly store: InvitationStore;
    readonly verify: ReturnType<typeof verifier>;
  }
>()("laranja/hosts/OwnerControl") {}

// Supplied only in the operator process. Never install this service in the
// claim handler or derive it from a visitor's request.
export class InvitationOperator extends Context.Service<
  InvitationOperator,
  {
    readonly reservation: typeof OwnerReservation.Encoded;
    readonly store: InvitationStore;
  }
>()("laranja/hosts/InvitationOperator") {}

export const firstOwnerKey = "installation/first-owner/v1";

const reservationOf = (input: typeof OwnerReservation.Encoded) =>
  Schema.decodeEffect(OwnerReservation)(input, strict).pipe(
    Effect.mapError(unavailable),
  );

const read = Effect.fnUntraced(function* (store: InvitationStore) {
  const object = yield* Effect.tryPromise({
    try: () => store.get(firstOwnerKey),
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
  return { saved, etag: object.etag };
});

const matching = Effect.fnUntraced(function* (
  store: InvitationStore,
  expected: typeof OwnerReservation.Type,
) {
  const record = yield* read(store);
  if (!matches(expected, record.saved.reservation)) return yield* conflict();
  return record;
});

// Recovery reads only the stored record. Pending says nothing about eligibility.
export const operatorInvitationRecord = Effect.gen(function* () {
  const operator = yield* InvitationOperator;
  const expected = yield* reservationOf(operator.reservation);
  const { saved } = yield* matching(operator.store, expected);
  return saved.state;
});

const inspect = Effect.fnUntraced(function* (
  store: InvitationStore,
  expected: typeof OwnerReservation.Type,
) {
  const record = yield* matching(store, expected);
  // Preserve a trusted observation across a slow or interrupted inventory read.
  if (record.saved.state === "pending") yield* trustedNow;
  const installed = yield* installedOwner(expected.target).pipe(
    Effect.mapError((error) =>
      error.reason === "conflict" ? conflict() : unavailable(),
    ),
  );
  const { openedAt, expiresAt } = expected;
  if (!matches(expected, { ...installed, openedAt, expiresAt }))
    return yield* conflict();
  return record;
});

// Trusted installer check only. This advances time even without a visitor.
export const verifiedFirstOwner = Effect.gen(function* () {
  const control = yield* OwnerControl;
  const expected = yield* reservationOf(control.reservation);
  const { saved } = yield* inspect(control.store, expected);
  if (saved.state === "pending") {
    const now = yield* trustedNow;
    if (now < saved.reservation.openedAt || now >= saved.reservation.expiresAt)
      return yield* denied();
  }
  return saved;
});
export const firstOwnerStatus = Effect.map(
  verifiedFirstOwner,
  (owner) => owner.state,
);

// Each caller checks its exact method, URL and origin before authenticating.
const authenticate = Effect.fnUntraced(function* (
  request: Request,
  reservation: typeof OwnerReservation.Type,
  verify: ReturnType<typeof verifier>,
) {
  const header = "Cf-Access-Jwt-Assertion";
  const token = request.headers.get(header);
  if (!token || token.includes(",")) return yield* denied();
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

// This operator read shares identity evidence with the claim but cannot
// bind a pending invitation. A claimed binding outlives that invitation.
export const firstOwnerSession = Effect.fnUntraced(function* (
  request: Request,
) {
  const control = yield* OwnerControl;
  const reservation = yield* reservationOf(control.reservation);
  const origin = "https://" + reservation.target.host;
  if (
    request.method !== "GET" ||
    request.url !== origin + "/" ||
    request.headers.get("Origin") !== origin
  )
    return yield* denied();
  const proof = yield* authenticate(request, reservation, control.verify);
  const earliest = Math.max(proof.iat, proof.nbf ?? proof.iat);
  const deadline = Math.min(proof.exp, proof.auth_time + 300);
  const now = yield* trustedNow;
  if (now < earliest || now >= deadline) return yield* denied();
  const owner = yield* verifiedFirstOwner;
  if (
    owner.state !== "claimed" ||
    !matches(owner.reservation, reservation) ||
    owner.boundAt > now ||
    proof.auth_time < owner.authenticatedAt
  )
    return yield* denied();
  const sample = trustedMillis.pipe(
    Effect.filterOrFail(
      (ms) => ms >= now * 1000 && ms < deadline * 1000,
      denied,
    ),
  );
  return { owner, sample };
});

function submissionFailure(
  clock: Clock.Clock,
  advance: Advance,
  window: { readonly start: number; readonly end: number },
) {
  const dispatch = observe(advance, clock.currentTimeMillisUnsafe());
  if (typeof dispatch !== "number") return dispatch;
  if (dispatch < window.start || dispatch >= window.end) return denied();
  // Durable advancement may cross a second. Retain the new observation
  // and refuse this attempt even if the new second is still eligible.
  const current = clock.currentTimeMillisUnsafe();
  if (Math.floor(current / 1000) === dispatch) return;
  const updated = observe(advance, current);
  return typeof updated === "number" ? denied() : updated;
}

export {
  observe as observeInvitationTime,
  submissionFailure as invitationSubmissionFailure,
};

// Only terminal decisions can replace a pending record. The time check
// and conditional write use a single synchronous dispatch boundary.
const commit = Effect.fnUntraced(function* (
  store: InvitationStore,
  etag: string,
  decision: Exclude<typeof OwnerRecord.Type, { state: "pending" }>,
  window: { readonly start: number; readonly end: number },
) {
  const clock = yield* Clock.Clock;
  const time = yield* InvitationTime;
  const bytes = yield* Schema.encodeEffect(codec)(decision).pipe(
    Effect.mapError(unavailable),
  );
  if (!withinRecordLimit(bytes)) return yield* unavailable();
  const result = yield* Effect.tryPromise({
    try: () =>
      time.exclusive<Promise<"applied" | "conflict" | OwnerClaimError>>(
        (advance) => {
          let open = true;
          let refusal: OwnerClaimError | undefined = unavailable();
          const guard = () => {
            if (!open) return false;
            open = false;
            refusal = submissionFailure(clock, advance, window);
            return !refusal;
          };
          try {
            const submitted = store.submitNow(
              firstOwnerKey,
              bytes,
              etag,
              guard,
            );
            // Observe late rejection even if releasing the lock throws.
            const completion = submitted?.completion.catch(unavailable);
            if (refusal || !completion)
              return Promise.resolve(refusal ?? unavailable());
            return completion;
          } finally {
            open = false;
          }
        },
      ),
    catch: unavailable,
  });
  if (typeof result !== "string" && Schema.is(OwnerClaimError)(result))
    return yield* result;
  if (result === "conflict") return yield* conflict();
  if (result !== "applied") return yield* unavailable();
  const confirmed = yield* read(store);
  if (!Schema.toEquivalence(OwnerRecord)(decision, confirmed.saved))
    return yield* unavailable();
});

export const revokeFirstOwnerInvitation = Effect.gen(function* () {
  const operator = yield* InvitationOperator;
  const reservation = yield* reservationOf(operator.reservation);
  const { saved, etag } = yield* inspect(operator.store, reservation);
  if (saved.state !== "pending") return yield* conflict();
  const now = yield* trustedNow;
  if (!(now >= reservation.openedAt && now < reservation.expiresAt))
    return yield* denied();
  yield* commit(
    operator.store,
    etag,
    { reservation, state: "revoked" },
    { start: now, end: reservation.expiresAt },
  );
  return "revoked" as const;
});

export const claimFirstOwner = Effect.fn("installation.claimFirstOwner")(
  function* (request: Request) {
    const control = yield* OwnerControl;
    const reservation = yield* reservationOf(control.reservation);
    const origin = "https://" + reservation.target.host;
    if (
      request.method !== "POST" ||
      request.url !== origin + "/_claim" ||
      request.headers.get("Origin") !== origin
    )
      return yield* denied();
    const proof = yield* authenticate(request, reservation, control.verify);
    const { saved, etag } = yield* inspect(control.store, reservation);
    if (saved.state !== "pending") return yield* conflict();
    const now = yield* Schema.decodeEffect(boundAt)(yield* trustedNow).pipe(
      Effect.mapError(unavailable),
    );
    const notBefore = Math.max(proof.iat, proof.nbf ?? proof.iat);
    if (
      proof.exp <= now ||
      notBefore > now ||
      !fresh(reservation, proof.auth_time, now)
    )
      return yield* denied();
    const claimed = {
      reservation,
      state: "claimed",
      authenticatedAt: proof.auth_time,
      boundAt: now,
    } as const;
    const deadline = Math.min(
      proof.exp,
      validUntil(reservation, proof.auth_time),
    );
    yield* commit(control.store, etag, claimed, {
      start: now,
      end: deadline,
    });
    return claimed.state;
  },
);
