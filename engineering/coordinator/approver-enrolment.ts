import { Clock, Effect, Option, Result, Schema } from "effect";
import { decodeJwt } from "jose";

import { Policy, Principal } from "../../src/hosts/access.ts";
import {
  verifiedFirstOwner,
  invitationSubmissionFailure,
  InvitationTime,
  InvitationWatermark,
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
type Advance = Parameters<typeof observeInvitationTime>[0];

// Before any read, registrationReader must assert the same journal owns the clock,
// owner store and writer. Use a tracked Access verifier with bounded signing
// key retrieval. Serialize enrolments through readback. Durably clear
// dispatch readiness before verification and restore only after retaining
// verified time or establishing a definite denial. Hold no transaction
// over key retrieval. A lost session must leave the journal stopped.
// The operator resolves project, policy and version independently of the
// nomination. Fence the registration, actual installation and
// terminal owner record under the installation lock. Any contradiction
// with the independently retained claim must leave dispatch durably
// stopped, including under the write lock. Commit together with dispatch
// readiness. For a refusal, compare the independently retained slot before
// and after restoring readiness, even when prepareReceipt was never called.
// False means definitely not inserted. Throw on uncertainty.
interface EnrolmentHost {
  readonly exclusive: <A, E, R>(
    effect: Effect.Effect<A, E, R>,
  ) => Effect.Effect<A, E, R>;
  readonly beginVerification: (
    time: typeof InvitationTime.Service,
    control: typeof OwnerControl.Service,
  ) => {
    readonly advance: Advance;
    readonly commit: () => void;
  };
  // Forward the third argument to the tracked verifier, including on
  // signed exp and nbf refusals. A one-sample denial cannot prove that
  // a replacement adapter honoured this contract.
  readonly verify: typeof OwnerControl.Service.verify;
  // Bind the live reader before verification. Read again synchronously
  // under the lock without relying on the writer to supply either value.
  readonly registrationReader: (
    time: typeof InvitationTime.Service,
    control: typeof OwnerControl.Service,
  ) => () => unknown;
  // Independently retained after the protected Platform read. The pin
  // is local to this operator and fenced through the synchronous insert.
  // Read synchronously, including inside the open transaction. Do not
  // use a journal reader that requires readiness or starts another lock.
  readonly platformPin: () => unknown;
  // Independently stop the admitted journal, even after a writer commits.
  // Withdraw admission outside the journal before throwing on uncertainty.
  readonly stop: () => void;
  // Bind these trusted checks directly to the journal. Never hand them or
  // the transaction to the writer. Reject ambient transactions on insertion
  // and refusal. Under the write lock compare the retained claim and empty
  // slot, run guard once, insert the pinned bytes and call confirmInsert.
  // Verify transaction continuity across both checks. No failed commit
  // may restore readiness. Discard both checks at the end of dispatch.
  readonly prepareReceipt: (
    expected: Receipt,
    guard: () => boolean,
    confirmInsert: () => void,
  ) => void;
  readonly insertIfCurrent: (receipt: Receipt) => boolean;
  // Read only from the same admitted journal with a ready installation,
  // intact clock and matching retained owner. Return the slot for comparison
  // or durably stop before throwing on contradictory evidence. Only absence
  // or lost transport is ambiguous.
  readonly readback: () => unknown;
}

const conflict = () => deny(409);
const unavailable = () => deny(503);
const refused = () => deny();
const sameOwner = Schema.toEquivalence(OwnerReservation);
const sameClaim = Schema.toEquivalence(ClaimedOwnerRecord);
const samePin = Schema.toEquivalence(VerificationPin);
const registrationJson = Schema.fromJsonString(EnrolmentRegistration);
const decodeRegistration = Schema.decodeUnknownOption(
  EnrolmentRegistration,
  strict,
);
const encodeRegistration = Schema.encodeOption(registrationJson);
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

// A clock fault must unwind the dispatch without restoring readiness.
function milliseconds(sample: number) {
  if (
    !Number.isSafeInteger(sample) ||
    !Schema.is(InvitationWatermark)(Math.floor(sample / 1000))
  )
    throw unavailable();
  return sample;
}

// One monotonic sequence for this request. Take every reading while
// readiness is durably off. A clock fault must unwind without a commit.
function deadlines(clock: Clock.Clock) {
  let last: bigint | undefined;
  function read() {
    const sample = clock.monotonicTimeNanosUnsafe();
    if (typeof sample !== "bigint" || (last !== undefined && sample < last))
      throw unavailable();
    last = sample;
    return sample;
  }
  return (nanos: bigint) => {
    const start = read();
    return {
      timeout: Effect.timeoutOrElse({
        duration: nanos,
        orElse: () => Effect.fail(unavailable()),
      }),
      // Synchronous work can delay the timeout callback.
      expired: () => read() - start >= nanos,
    };
  };
}

const verifyAccess = Effect.fnUntraced(function* (
  host: EnrolmentHost,
  raw: string,
  request: Request,
) {
  // Arm before accessing any clock member. A getter can fail before
  // sampling starts. Never restore readiness in a finalizer.
  const session = host.beginVerification(
    yield* InvitationTime,
    yield* OwnerControl,
  );
  const source = yield* Clock.Clock;
  const samples: number[] = [];
  // An adapter catching a defect cannot turn it into a definite denial.
  let faulted = false;
  const fault = () => {
    faulted = true;
  };
  // Access can attest only its two effectful millisecond reads. Refuse
  // every other wall read before it can observe an unretained expiry.
  // Span timing stays disabled throughout enrolment.
  let open = true;
  let reading = false;
  const unexpected = (): never => {
    fault();
    throw unavailable();
  };
  const verificationClock = {
    currentTimeNanos: Effect.sync(unexpected),
    currentTimeNanosUnsafe: unexpected,
    currentTimeMillisUnsafe: unexpected,
    monotonicTimeNanos: source.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
    sleep: (duration) => source.sleep(duration),
    currentTimeMillis: Effect.suspend(() => {
      if (!open || reading || samples.length >= 2) return unexpected();
      reading = true;
      return source.currentTimeMillis;
    }).pipe(
      Effect.map((sample) => {
        samples.push(milliseconds(sample));
        reading = false;
        return sample;
      }),
      Effect.onError(() => Effect.sync(fault)),
    ),
  } satisfies Clock.Clock;
  const tracked = recoveryClock(verificationClock, 0);
  const deadline = deadlines(source);
  const verification = deadline(10_000_000_000n);
  let verified = false;
  // The verifier may finish after a timeout. Its callback can attest
  // only this in-memory pair and never has access to the journal.
  const auth = yield* Effect.suspend(() =>
    host.verify(raw, request, (before, after) => {
      if (!open) return;
      if (
        verified ||
        samples.length !== 2 ||
        samples[0] !== before ||
        samples[1] !== after
      ) {
        fault();
        throw unavailable();
      }
      verified = true;
    }),
  ).pipe(
    Effect.provideService(Clock.Clock, tracked.clock),
    Effect.result,
    verification.timeout,
    Effect.ensuring(
      Effect.sync(() => {
        open = false;
      }),
    ),
  );
  // Only a definite Access denial can close verification without consent.
  // A successful verification or a second sample requires the exact pair.
  if (
    faulted ||
    reading ||
    verification.expired() ||
    (Result.isFailure(auth) && auth.failure.status !== 403)
  )
    return yield* Effect.fail(unavailable());
  if (
    verified
      ? samples.length !== 2
      : Result.isSuccess(auth) || samples.length > 1
  )
    return yield* Effect.fail(unavailable());
  if (verified) {
    for (const sample of samples) {
      const observed = observeInvitationTime(session.advance, sample);
      if (typeof observed !== "number" && observed.reason === "unavailable")
        throw observed;
    }
  }
  session.commit();
  if (Result.isFailure(auth)) return yield* Effect.fail(auth.failure);
  // Only dispatch may sample synchronously, inside its journal guard.
  const clock = {
    ...verificationClock,
    currentTimeMillisUnsafe: () =>
      milliseconds(source.currentTimeMillisUnsafe()),
  } satisfies Clock.Clock;
  return { actor: auth.success, tracked: { ...tracked, clock, deadline } };
});

const confirmation = Effect.fnUntraced(function* (
  expected: Registration,
  request: Request,
  host: EnrolmentHost,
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
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    rules.policy,
  ).pipe(Effect.mapError(unavailable));
  // Delay cancellation only through bounded verification and retention.
  const { actor, tracked } = yield* verifyAccess(
    host,
    raw,
    new Request(request.url, { headers: { [header]: token } }),
  ).pipe(Effect.uninterruptible);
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

export const enrolApprover = Effect.fnUntraced(
  function* (host: EnrolmentHost, request: Request) {
    const time = yield* InvitationTime;
    const control = yield* OwnerControl;
    const readRegistration = host.registrationReader(time, control);
    const expected = yield* Schema.decodeUnknownEffect(EnrolmentRegistration)(
      readRegistration(),
      strict,
    ).pipe(Effect.mapError(conflict));
    // Keep an immutable copy of every reviewed field outside the writer.
    const reviewed = yield* Schema.encodeEffect(registrationJson)(
      expected,
    ).pipe(Effect.mapError(unavailable));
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
      host,
    );
    const { clock } = tracked;
    // Retain a trusted observation across the asynchronous inventory read.
    const inspection = time.exclusive((advance) => {
      const now = clock.currentTimeMillisUnsafe();
      const observed = observeInvitationTime(advance, now);
      if (typeof observed === "number")
        return { checkedAt: now, inventory: tracked.deadline(30_000_000_000n) };
      if (observed.reason === "unavailable") throw observed;
      return undefined;
    });
    if (!inspection) return yield* Effect.fail(conflict());
    const { checkedAt, inventory } = inspection;
    if (!tracked.validAt(actor.sessionActiveAt, checkedAt, checkedAt))
      return yield* Effect.fail(conflict());
    const inspect = verifiedFirstOwner.pipe(
      Effect.mapError((error) =>
        error.reason === "unavailable" ? unavailable() : conflict(),
      ),
      inventory.timeout,
      Effect.result,
    );
    const dispatch = (
      claim: Effect.Success<typeof inspect>,
      advance: Advance,
    ) => {
      const late = inventory.expired();
      // Retain the final observation even after a late or failed inspection.
      const sampled = clock.currentTimeMillisUnsafe();
      const recordedAt = observeInvitationTime(advance, sampled);
      if (typeof recordedAt !== "number") {
        if (recordedAt.reason === "unavailable") throw recordedAt;
        return;
      }
      if (late) return null;
      if (Result.isFailure(claim))
        return claim.failure.status === 503 ? null : undefined;
      if (
        claim.success.state !== "claimed" ||
        !sameClaim(claim.success, nomination.owner)
      )
        return;
      const window = {
        start: recordedAt,
        end: recordedAt + 1,
      };
      const stillCurrent = Option.liftThrowable(
        () =>
          Option.exists(readPin(host.platformPin()), (live) =>
            samePin(live, pin),
          ) &&
          decodeRegistration(readRegistration()).pipe(
            Option.flatMap(encodeRegistration),
            Option.contains(reviewed),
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
      let guard: "unused" | "checking" | "checked" | "confirmed" | "closed" =
        "unused";
      // An existing receipt skips the guard and returns false (conflict).
      // Only a guard that cannot read the current binding sets null.
      let passed: boolean | null = false;
      let contradiction = false;
      const uncertain = () =>
        contradiction ||
        guard === "checking" ||
        (guard === "checked" && passed === true);
      const closeGuard = () => {
        if (guard === "closed") return;
        const stop = uncertain();
        guard = "closed";
        if (stop) host.stop();
      };
      let latest = sampled;
      const submissionClock = {
        ...clock,
        currentTimeMillisUnsafe() {
          const now = clock.currentTimeMillisUnsafe();
          if (now < latest) throw unavailable();
          latest = now;
          return now;
        },
      };
      const beforeInsert = () => {
        if (guard === "closed") return false;
        if (guard !== "unused") {
          contradiction = true;
          if (guard === "confirmed") closeGuard();
          return false;
        }
        guard = "checking";
        // Even a changed or unavailable pin must retain an observed expiry.
        const matches = stillCurrent();
        const error = invitationSubmissionFailure(
          submissionClock,
          advance,
          window,
        );
        if (error?.reason === "unavailable") throw error;
        passed = Option.isNone(matches) ? null : !error && matches.value;
        guard = "checked";
        return passed === true;
      };
      const confirmInsert = () => {
        if (guard !== "checked" || contradiction || !passed) {
          contradiction = true;
          throw unavailable();
        }
        // A failed check cannot be retried inside the same transaction.
        guard = "checking";
        const matches = stillCurrent();
        const written = submissionClock.currentTimeMillisUnsafe();
        if (
          contradiction ||
          !Option.contains(matches, true) ||
          Math.floor(written / 1000) !== recordedAt
        )
          throw unavailable();
        guard = "confirmed";
      };
      try {
        // Each side receives a separate copy of the signed proposal.
        // Neither can change the other's input or the comparison value.
        host.prepareReceipt(
          structuredClone(decoded.value),
          beforeInsert,
          confirmInsert,
        );
        const applied = host.insertIfCurrent(structuredClone(decoded.value));
        if (typeof applied !== "boolean" || applied !== Boolean(passed))
          contradiction = true;
        if (uncertain()) throw unavailable();
        if (passed === null) return null;
        return applied ? decoded.value : undefined;
      } finally {
        // A lost reply alone still permits independent journal readback.
        closeGuard();
      }
    };
    // An ordinary inventory refusal or timeout still reaches dispatch to
    // retain the final samples. A defect or interruption has no result.
    // Close the cancellation gap between inspection and synchronous dispatch.
    const receipt = yield* Effect.uninterruptibleMask((restore) =>
      restore(inspect).pipe(
        Effect.onError(() => Effect.sync(() => host.stop())),
        Effect.map((claim) =>
          time.exclusive((advance) => dispatch(claim, advance)),
        ),
      ),
    );
    if (receipt === null) return yield* Effect.fail(unavailable());
    if (!receipt) return yield* Effect.fail(conflict());
    const raw = host.readback();
    if (raw === null || raw === undefined)
      return yield* Effect.fail(unavailable());
    // A transport failure above is ambiguous. Once a value is returned,
    // every failure while inspecting it contradicts the expected receipt.
    return yield* Effect.try({
      try() {
        const saved = Option.getOrThrow(readReceipt(raw));
        if (!sameReceipt(saved, receipt)) throw unavailable();
        return saved;
      },
      catch() {
        host.stop();
        return unavailable();
      },
    });
  },
  (effect, host) => Effect.suspend(() => host.exclusive(effect)),
  // Sanitise adapter defects before closing the operator span.
  Effect.catchDefect(() => Effect.fail(unavailable())),
  // A timed span would touch the operator clock outside admission.
  Effect.withSpan("installation.enrolApprover"),
  Effect.withTracerTiming(false),
);
