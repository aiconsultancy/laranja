import { Clock, Effect, Option, Schema } from "effect";
import { decodeJwt } from "jose";

import { Policy, Principal } from "../../src/hosts/access.ts";
import {
  verifiedFirstOwner,
  invitationSubmissionFailure,
  InvitationTime,
  OwnerControl,
  ClaimedOwnerRecord,
  observeInvitationTime,
  OwnerReservation,
} from "../../src/hosts/first-owner.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { InstallationPlan } from "../../src/hosts/installation.ts";
import { VerificationPin } from "../../src/hosts/verify-installation.ts";
import { deny } from "./authority.ts";
import { Scope } from "./environment.ts";
import { recoveryClock } from "./hold-clock.ts";
import { Authority } from "./journal.ts";
import { active, Rules } from "./permissions.ts";

const strict = { onExcessProperty: "error" } as const;
const seconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000_000_000, maximum: 9_999_999_999 }),
);
const policyVersion = Authority.fields.policyVersion;
export const ApproverNomination = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
    Schema.brand("ApproverNominationId"),
  ),
  owner: ClaimedOwnerRecord,
  scope: Scope,
  nominee: Principal.check(Schema.isPattern(/^user:/)),
  openedAt: seconds.pipe(Schema.brand("ApproverNominationTime")),
  expires: Schema.Int.check(
    Schema.isBetween({
      minimum: 1_000_000_000_000,
      maximum: 9_999_999_999_999,
    }),
  ).pipe(Schema.brand("ApproverNominationExpiry")),
  policyVersion,
}).check(
  Schema.makeFilter(
    ({ owner, nominee, openedAt, expires }) =>
      nominee !== owner.reservation.ownerPrincipal &&
      openedAt > owner.boundAt &&
      openedAt * 1000 < expires,
  ),
);

const signed = Schema.Struct({
  laranja_enrolment: Schema.String.check(
    Schema.isPattern(/^[a-f0-9]{64}$/),
  ).pipe(Schema.brand("ApproverNominationDigest")),
  auth_time: seconds.pipe(Schema.brand("ApproverSignIn")),
  iat: seconds,
  exp: seconds,
  nbf: Schema.optionalKey(seconds),
  identity_provider_id: OwnerReservation.fields.provider,
  aud: Schema.Tuple([Policy.fields.audience]),
  email_verified: Schema.Literal(true),
  email: Schema.String.check(Schema.isPattern(/^[^@\s]+@[^@\s]+$/)),
  common_name: Schema.optionalKey(Schema.Never),
  service_token_status: Schema.optionalKey(Schema.Never),
});
export const nominationDigest = Effect.fnUntraced(function* (
  nomination: typeof ApproverNomination.Type,
) {
  const json = yield* Schema.encodeEffect(
    Schema.fromJsonString(ApproverNomination),
  )(nomination);
  return signed.fields.laranja_enrolment.make(hash("EnrolApprover\n" + json));
});
export const EnrolmentReceipt = Schema.Struct({
  action: Schema.Literal("EnrolApprover"),
  nomination: ApproverNomination,
  authenticatedAt: signed.fields.auth_time,
  recordedAt: seconds.pipe(Schema.brand("ApproverEnrolmentTime")),
}).check(
  Schema.makeFilter(
    ({ nomination, authenticatedAt, recordedAt }) =>
      nomination.openedAt < authenticatedAt &&
      authenticatedAt <= recordedAt &&
      recordedAt < authenticatedAt + 300 &&
      (recordedAt + 1) * 1000 <= nomination.expires,
  ),
);

export const EnrolmentRegistration = Schema.Struct({
  nomination: ApproverNomination,
  project: Schema.Struct({ plan: InstallationPlan, scope: Scope }),
  rules: Rules,
  policyVersion,
});
type Registration = typeof EnrolmentRegistration.Type;
type Receipt = typeof EnrolmentReceipt.Type;

// Before any read, current must assert the same journal owns the clock,
// owner store and writer. Use a tracked Access verifier with bounded signing
// key retrieval. For a verified principal and well-formed session window,
// take both samples before journal I/O, even on a time-based denial.
// The operator resolves project, policy and version independently of the
// nomination. Fence the registration, actual installation and
// terminal owner record under the installation lock. Every owner and
// inventory read must quarantine a contradiction with the independently
// retained claim, including under the write lock. Acquire the write
// transaction before comparing them and the empty slot. Run guard once,
// immediately before synchronous insertion.
// Commit together with dispatch readiness. False means definitely not
// inserted. Throw on uncertainty. Only read back from an admitted, ready
// installation with the same retained claim and intact clock.
interface EnrolmentHost {
  readonly verify: typeof OwnerControl.Service.verify;
  readonly current: (
    time: typeof InvitationTime.Service,
    control: typeof OwnerControl.Service,
  ) => unknown;
  // Independently retained after the protected Platform read. The pin
  // is local to this operator and fenced through the synchronous insert.
  // Read synchronously, including inside the open transaction. Do not
  // use a journal reader that requires readiness or starts another lock.
  readonly platformPin: () => unknown;
  readonly insertIfCurrent: (
    expected: Registration,
    receipt: Receipt,
    guard: () => boolean,
  ) => boolean;
  readonly recorded: () => unknown;
}

const conflict = () => deny(409);
const unavailable = () => deny(503);
const refused = () => deny();
const sameOwner = Schema.toEquivalence(OwnerReservation);
const sameClaim = Schema.toEquivalence(ClaimedOwnerRecord);
const samePin = Schema.toEquivalence(VerificationPin);
const readPin = Schema.decodeUnknownOption(VerificationPin, strict);
const sameReceipt = Schema.toEquivalence(EnrolmentReceipt);
const makeReceipt = Schema.decodeOption(EnrolmentReceipt, strict);
const readReceipt = Schema.decodeUnknownOption(EnrolmentReceipt, strict);

function bound({ project, rules, nomination, policyVersion }: Registration) {
  const { scope, owner, nominee } = nomination;
  const { reservation } = owner;
  const { policy } = rules;
  const target = policy.changeScope;
  return (
    target !== undefined &&
    scope ===
      [target.organizationId, target.projectId, "production"].join("/") &&
    scope === project.scope &&
    scope === rules.scope &&
    project.plan === reservation.plan &&
    policyVersion === nomination.policyVersion &&
    policy.issuer === reservation.issuer &&
    policy.audience === reservation.audience &&
    policy.runner !== nominee &&
    rules.observer !== nominee &&
    rules.rollbackRecovery?.successor !== nominee &&
    !rules.delegations.some(
      ({ agent, delegator }) => agent === nominee || delegator === nominee,
    )
  );
}

const confirmation = Effect.fnUntraced(function* (
  expected: Registration,
  request: Request,
  verify: EnrolmentHost["verify"],
) {
  const control = yield* OwnerControl;
  const { nomination, rules } = expected;
  const { owner, nominee } = nomination;
  const reservation = yield* Schema.decodeEffect(OwnerReservation)(
    control.reservation,
    strict,
  ).pipe(Effect.mapError(unavailable));
  const origin = "https://" + reservation.target.host;
  const header = "Cf-Access-Jwt-Assertion";
  const token = request.headers.get(header);
  if (
    !bound(expected) ||
    !sameOwner(reservation, owner.reservation) ||
    !token ||
    token.includes(",") ||
    request.method !== "POST" ||
    request.body !== null ||
    request.url !== origin + "/_enrol-approver" ||
    request.headers.get("Origin") !== origin ||
    request.headers.get("Sec-Fetch-Site") !== "same-origin" ||
    request.headers.get("X-Laranja-Nomination") !== nomination.id
  )
    return yield* Effect.fail(refused());
  // Access samples the operator clock before fetching the signing key.
  // Only after verification do we retain those observations under lock.
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    rules.policy,
  ).pipe(Effect.mapError(unavailable));
  const time = yield* InvitationTime;
  const tracked = recoveryClock(yield* Clock.Clock, 0);
  // Finish this single bounded signature check and retain verified time
  // even when interrupted during key lookup. All later work is interruptible.
  let retained = false;
  const actor = yield* verify(
    raw,
    new Request(request.url, { headers: { [header]: token } }),
    (sampled, checked) => {
      // Never restore readiness between verification samples. Preserve
      // either valid observation even if the other is out of range.
      const observations = time.exclusive((advance) => [
        observeInvitationTime(advance, sampled),
        observeInvitationTime(advance, checked),
      ]);
      for (const observed of observations)
        if (typeof observed !== "number" && observed.reason === "unavailable")
          throw observed;
      if (retained) throw unavailable();
      retained = true;
    },
  ).pipe(
    Effect.provideService(Clock.Clock, tracked.clock),
    Effect.uninterruptible,
  );
  // Both the validation instant and the issued-at check must be retained.
  if (!retained) return yield* Effect.fail(unavailable());
  // The coordinator's verifier grant excludes production Admins. There
  // is no release target yet and this operation cannot decide a Change.
  if (actor.principal !== nominee || !actor.allowed("register"))
    return yield* Effect.fail(refused());
  const payload = yield* Effect.try({
    try: () => decodeJwt(token),
    catch: refused,
  });
  const proof = yield* Schema.decodeUnknownEffect(signed)(payload).pipe(
    Effect.mapError(refused),
  );
  const digest = yield* nominationDigest(nomination).pipe(
    Effect.mapError(unavailable),
  );
  if (
    proof.laranja_enrolment !== digest ||
    proof.identity_provider_id !== reservation.provider ||
    proof.email.toLowerCase() === reservation.target.owner ||
    proof.auth_time > proof.iat
  )
    return yield* Effect.fail(refused());
  return { proof, actor, tracked };
});

export const enrolApprover = Effect.fn("installation.enrolApprover")(
  function* (host: EnrolmentHost, request: Request) {
    const time = yield* InvitationTime;
    const control = yield* OwnerControl;
    const expected = yield* Schema.decodeUnknownEffect(EnrolmentRegistration)(
      host.current(time, control),
      strict,
    ).pipe(Effect.mapError(conflict));
    const { nomination, rules } = expected;
    const pin = Option.getOrUndefined(readPin(host.platformPin()));
    const { reservation } = nomination.owner;
    if (
      !pin?.platform ||
      Scope.make(pin.platform.scope) !== nomination.scope ||
      pin.release.plan !== reservation.plan ||
      pin.release.account !== reservation.target.account ||
      pin.release.host !== reservation.target.host ||
      pin.release.version !== reservation.target.version
    )
      return yield* Effect.fail(conflict());
    const { proof, actor, tracked } = yield* confirmation(
      expected,
      request,
      host.verify,
    );
    const clock = yield* Clock.Clock;
    // Retain a trusted observation across the asynchronous inventory read.
    const checkedAt = time.exclusive((advance) => {
      const now = clock.currentTimeMillisUnsafe();
      const observed = observeInvitationTime(advance, now);
      return typeof observed === "number" ? now : observed;
    });
    if (typeof checkedAt !== "number")
      return yield* Effect.fail(
        checkedAt.reason === "unavailable" ? unavailable() : conflict(),
      );
    if (!tracked.validAt(actor.sessionActiveAt, checkedAt, checkedAt))
      return yield* Effect.fail(conflict());
    const claim = yield* verifiedFirstOwner.pipe(
      Effect.mapError((error) =>
        error.reason === "unavailable" ? unavailable() : conflict(),
      ),
    );
    if (claim.state !== "claimed" || !sameClaim(claim, nomination.owner))
      return yield* Effect.fail(conflict());

    const receipt = time.exclusive((advance) => {
      const sampled = clock.currentTimeMillisUnsafe();
      const recordedAt = observeInvitationTime(advance, sampled);
      if (typeof recordedAt !== "number")
        return recordedAt.reason === "unavailable" ? null : undefined;
      const window = {
        start: recordedAt,
        end: recordedAt + 1,
      };
      let uncertain = false;
      const pinMatches = Option.liftThrowable(() =>
        Option.exists(readPin(host.platformPin()), (live) =>
          samePin(live, pin),
        ),
      );
      const decoded = makeReceipt({
        action: "EnrolApprover",
        nomination,
        authenticatedAt: proof.auth_time,
        recordedAt,
      });
      // Keep the entire submission second within both grant and session.
      const last = window.end * 1000 - 1;
      if (
        Option.isNone(decoded) ||
        !tracked.validAt(actor.sessionActiveAt, checkedAt, sampled) ||
        !active(rules, nomination.nominee, last)
      )
        return;
      let open = true;
      let passed = false;
      let repeated = false;
      try {
        const applied = host.insertIfCurrent(expected, decoded.value, () => {
          if (!open) {
            repeated = true;
            return false;
          }
          open = false;
          uncertain = true;
          // Even a changed or unavailable pin must retain an observed expiry.
          const matches = pinMatches();
          const error = invitationSubmissionFailure(clock, advance, window);
          uncertain = Option.isNone(matches) || error?.reason === "unavailable";
          passed = !error && Option.contains(matches, true);
          return passed;
        });
        if (repeated || uncertain) return null;
        if (applied === false) return;
        return applied === true && passed ? decoded.value : null;
      } finally {
        open = false;
      }
    });
    if (receipt === null) return yield* Effect.fail(unavailable());
    if (!receipt) return yield* Effect.fail(conflict());
    const saved = readReceipt(host.recorded());
    if (!Option.exists(saved, (value) => sameReceipt(value, receipt)))
      return yield* Effect.fail(unavailable());
    return receipt;
  },
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
