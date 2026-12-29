import { randomBytes } from "node:crypto";

import { Clock, Context, Effect, Option, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import { ProductionEnvironment } from "./environment-scope.ts";
import {
  firstOwnerSession,
  verifiedFirstOwner,
  OwnerRecord,
  InvitationTime,
  invitationSubmissionFailure,
  OwnerControl,
  OwnerReservation,
} from "./first-owner.ts";
import { Version } from "./gateway-version.ts";
import {
  installedOwner,
  InstallationApplication,
  InstallationError,
  InstallationPlan,
  InstallationReader,
  InstallationTarget,
} from "./installation.ts";
import { SelfManifest } from "./platform-receipts.ts";
import { Origin } from "./release-origin.ts";

const strict = { onExcessProperty: "error" } as const;
const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const time = Schema.Int.check(
  Schema.isBetween({ minimum: 1_000_000_000_000, maximum: 9_999_999_999_999 }),
).pipe(Schema.brand("InstallationProbeTime"));
const epoch = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: Number.MAX_SAFE_INTEGER }),
).pipe(Schema.brand("InstallationVerificationEpoch"));
const Release = Schema.Struct({
  account: InstallationTarget.fields.account,
  host: InstallationTarget.fields.host,
  version: InstallationTarget.fields.version,
  plan: InstallationPlan,
  revision: Revision,
  cliDigest: SelfManifest.fields.cliDigest,
  moduleDigest: SelfManifest.fields.moduleDigest,
  coordinatorDigest: digest.pipe(Schema.brand("InstallationCoordinatorDigest")),
  gatewayVersion: Version,
});
const alternates = Schema.NonEmptyArray(Origin).check(
  Schema.isMaxLength(32),
  Schema.makeFilter((items) => new Set(items).size === items.length),
);
const platform = Schema.Struct({
  team: Schema.Literal("Platform"),
  name: Schema.Literal("Laranja"),
  scope: ProductionEnvironment.check(
    Schema.isPattern(/\/laranja\/production$/),
  ),
});
export const VerificationPin = Schema.Struct({
  platform: Schema.optionalKey(platform),
  epoch,
  release: Release,
  alternates,
});
const ProbeId = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("InstallationProbeId"),
);
export const InstallationMeasurement = Schema.Struct({
  probeId: ProbeId,
  epoch,
  startedAt: time,
  finishedAt: time,
  serving: Release,
  health: Schema.Struct({
    status: Schema.Literal(200),
    api: Schema.Literal("ready"),
    dashboard: Schema.Literal("ready"),
    coordinator: Schema.Literal("ready"),
    gatewayVersion: Version,
  }),
  challenge: Schema.Struct({
    anonymous: Schema.Literal(true),
    status: Schema.Literal(302),
    application: InstallationApplication,
  }),
  denied: Schema.NonEmptyArray(
    Schema.Struct({
      origin: Origin,
      status: Schema.Literal(403),
      verifiedPolicyDenial: Schema.Literal(true),
    }),
  ).check(Schema.isMaxLength(32)),
  project: Schema.Struct({
    platform: Schema.optionalKey(platform),
    release: Release,
    selfManaged: Schema.Literal(true),
    protected: Schema.Literal(true),
  }),
});
export const InstallationVerification = Schema.Struct({
  ...InstallationTarget.fields,
  healthy: Schema.Literal(true),
  protected: Schema.Literal(true),
  selfManaged: Schema.Literal(true),
  claim: Schema.Literals(["pending", "claimed"]),
});

// The operator owns the immutable release pin and complete alternate origin
// inventory. The independent probe reads the serving deployment, public
// boundary and protected project. No command supplies any of these facts.
export class InstallationVerifier extends Context.Service<
  InstallationVerifier,
  {
    readonly current: () => unknown;
    readonly probe: (
      target: typeof InstallationTarget.Type,
      probeId: typeof ProbeId.Type,
    ) => Effect.Effect<unknown, InstallationError>;
  }
>()("laranja/hosts/InstallationVerifier") {}

const sameReservation = Schema.toEquivalence(OwnerReservation);
const sameRelease = Schema.toEquivalence(Release);
const samePin = Schema.toEquivalence(VerificationPin);
const sameApplication = Schema.toEquivalence(InstallationApplication);
const unavailable = () => InstallationError.make({ reason: "evidence" });
const changed = () => InstallationError.make({ reason: "changed" });
const readPin = Schema.decodeUnknownOption(VerificationPin, strict);
const current = (host: typeof InstallationVerifier.Service) =>
  Effect.try({
    try: () => readPin(host.current()),
    catch: unavailable,
  }).pipe(
    Effect.flatMap(
      Option.match({ onNone: unavailable, onSome: Effect.succeed }),
    ),
  );

function confirmed(
  probeId: typeof ProbeId.Type,
  pin: typeof VerificationPin.Type,
  observed: typeof InstallationMeasurement.Type,
  reservation: typeof OwnerReservation.Type,
) {
  const { release, alternates } = pin;
  const { host } = reservation.target;
  const { issuer, provider, audience } = reservation;
  const denied = new Set(observed.denied.map((row) => row.origin));
  return (
    observed.probeId === probeId &&
    observed.epoch === pin.epoch &&
    observed.project.platform?.scope === pin.platform?.scope &&
    sameRelease(release, observed.serving) &&
    sameRelease(release, observed.project.release) &&
    observed.health.gatewayVersion === release.gatewayVersion &&
    sameApplication(observed.challenge.application, {
      host,
      issuer,
      provider,
      audience,
    }) &&
    observed.denied.length === alternates.length &&
    alternates.every(
      (origin) => origin !== "https://" + host && denied.has(origin),
    )
  );
}

const readTime = Clock.currentTimeMillis.pipe(
  Effect.flatMap(Schema.decodeEffect(time)),
  Effect.mapError(unavailable),
);
const beforeDeadline = (elapsed: bigint) =>
  elapsed >= 0n && elapsed < 30_000_000_000n;
function withinProbeWindow(
  observed: typeof InstallationMeasurement.Type,
  entered: typeof time.Type,
  start: typeof time.Type,
  end: typeof time.Type,
  now: typeof time.Type,
) {
  return (
    entered <= start &&
    now - entered < 30_000 &&
    start <= observed.startedAt &&
    observed.startedAt <= observed.finishedAt &&
    observed.finishedAt <= end &&
    end <= now
  );
}

const pinnedTarget = Effect.fnUntraced(function* (
  input: unknown,
  pin: typeof VerificationPin.Type,
) {
  const control = yield* OwnerControl;
  const reservation = yield* Schema.decodeEffect(OwnerReservation)(
    control.reservation,
    strict,
  ).pipe(Effect.mapError(unavailable));
  const installed = yield* installedOwner(input).pipe(
    Effect.mapError(({ reason }) =>
      Schema.is(InstallationError.fields.reason)(reason)
        ? InstallationError.make({ reason })
        : unavailable(),
    ),
  );
  const { target, plan } = installed;
  const { openedAt, expiresAt } = reservation;
  const reader = yield* InstallationReader;
  const { release } = pin;
  if (
    !sameReservation(reservation, { ...installed, openedAt, expiresAt }) ||
    release.host !== target.host ||
    release.account !== target.account ||
    release.version !== target.version ||
    release.cliDigest !== reader.pin.cliDigest ||
    release.plan !== plan
  )
    return yield* changed();
  return { target, reservation };
});
const sessionOwner = Schema.toEquivalence(OwnerRecord);
type OwnerRead = Effect.Success<ReturnType<typeof firstOwnerSession>> &
  typeof InstalledPlatformQuery.Type;
const inspect = Effect.fn("installation.verify")(
  function* (input: unknown, ownerRead?: OwnerRead) {
    const began = yield* Clock.monotonicTimeNanos;
    const sample = ownerRead
      ? ownerRead.sample.pipe(
          Effect.flatMap(Schema.decodeEffect(time)),
          Effect.mapError(unavailable),
        )
      : readTime;
    const entered = yield* sample;
    const host = yield* InstallationVerifier;
    const pin = yield* current(host);
    if (ownerRead && pin.platform?.scope !== ownerRead.scope)
      return yield* changed();
    const { target, reservation } = yield* pinnedTarget(input, pin);
    const { openedAt, expiresAt } = reservation;
    const probeId = ProbeId.make(randomBytes(16).toString("hex"));
    const start = yield* sample;
    const observed = yield* Schema.decodeUnknownEffect(InstallationMeasurement)(
      yield* Effect.suspend(() => host.probe(target, probeId)).pipe(
        Effect.mapError(unavailable),
      ),
      strict,
    ).pipe(Effect.mapError(unavailable));
    const end = yield* sample;
    if (!confirmed(probeId, pin, observed, reservation))
      return yield* changed();
    // Re-inspect the inventory and the durable owner binding after probing.
    const saved = yield* verifiedFirstOwner;
    const claim = saved.state;
    if (
      claim === "revoked" ||
      (ownerRead && !sessionOwner(saved, ownerRead.owner))
    )
      return yield* unavailable();
    const latest = yield* current(host);
    const now = yield* sample;
    const elapsed = (yield* Clock.monotonicTimeNanos) - began;
    if (!samePin(pin, latest)) return yield* changed();
    if (
      !beforeDeadline(elapsed) ||
      !withinProbeWindow(observed, entered, start, end, now) ||
      (claim === "pending" &&
        (now < openedAt * 1000 || now >= expiresAt * 1000))
    )
      return yield* unavailable();
    const verification = InstallationVerification.make({
      ...target,
      healthy: true,
      protected: true,
      selfManaged: true,
      claim,
    });
    return {
      verification,
      observedAt: observed.finishedAt,
      pin,
      checkedAt: now,
      entered,
    };
  },
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(unavailable()),
  }),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);

export const verifyInstallation = (input: unknown) =>
  Effect.map(inspect(input), ({ verification }) => verification);

const recovery =
  "If sign-in fails, contact the independent operator. Preserve Access and data. Restore a compatible version using the retained receipt, then verify sign-in and reconcile before resuming changes.";
export const InstalledPlatformQuery = Schema.Struct({
  scope: platform.fields.scope,
});
export const InstalledPlatform = Schema.Struct({
  ...platform.fields,
  version: InstallationTarget.fields.version,
  healthy: InstallationVerification.fields.healthy,
  protected: InstallationVerification.fields.protected,
  observedAt: time,
  recovery: Schema.Literal(recovery),
});

// An offline owner read only. The operator resolves the project and pin.
// Neither the caller nor a successful read can authorise a change.
export const readInstalledPlatform = Effect.fn("installation.readPlatform")(
  function* (request: Request, input: unknown) {
    const { scope } = yield* Schema.decodeUnknownEffect(InstalledPlatformQuery)(
      input,
      strict,
    );
    const clock = yield* Clock.Clock;
    const began = clock.monotonicTimeNanosUnsafe();
    const session = yield* firstOwnerSession(request);
    const { verification, observedAt, pin, checkedAt, entered } =
      yield* inspect(session.owner.reservation.target, { ...session, scope });
    const result = InstalledPlatform.make({
      team: "Platform",
      name: "Laranja",
      scope,
      version: verification.version,
      healthy: verification.healthy,
      protected: verification.protected,
      observedAt,
      recovery,
    });
    const host = yield* InstallationVerifier;
    const journal = yield* InvitationTime;
    // The owner sample at checkedAt passed both whole-second deadlines.
    // Keep that same second through the guard, commit and delivery.
    const second = Math.floor(checkedAt / 1000);
    const failure = journal.exclusive((advance) =>
      invitationSubmissionFailure(clock, advance, {
        start: second,
        end: second + 1,
      }),
    );
    if (failure) return yield* unavailable();
    // Closing the clock transaction can itself take time or invalidate
    // admission. Take one synchronous pin and time check after it closes.
    const latest = readPin(host.current());
    const now = clock.currentTimeMillisUnsafe();
    if (!Schema.is(time)(now)) return yield* unavailable();
    const deliverySecond = Math.floor(now / 1000);
    if (deliverySecond > second) {
      // A refused late delivery must not lose the newer clock observation.
      journal.exclusive((advance) => advance(deliverySecond));
      return yield* unavailable();
    }
    if (
      !Option.exists(latest, (value) => samePin(value, pin)) ||
      now < checkedAt ||
      now - entered >= 30_000 ||
      !beforeDeadline(clock.monotonicTimeNanosUnsafe() - began)
    )
      return yield* unavailable();
    return result;
  },
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(unavailable()),
  }),
  Effect.mapError(unavailable),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
