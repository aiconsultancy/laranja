import { randomBytes } from "node:crypto";

import { Clock, Context, Effect, Option, Schema } from "effect";

import { Revision } from "../preview-plan/index.ts";
import {
  firstOwnerStatus,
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
export const VerificationPin = Schema.Struct({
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

export const verifyInstallation = Effect.fn("installation.verify")(
  function* (input: unknown) {
    const began = yield* Clock.monotonicTimeNanos;
    const entered = yield* readTime;
    const host = yield* InstallationVerifier;
    const pin = yield* current(host);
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
    const probeId = ProbeId.make(randomBytes(16).toString("hex"));
    const start = yield* readTime;
    const observed = yield* Schema.decodeUnknownEffect(InstallationMeasurement)(
      yield* Effect.suspend(() => host.probe(target, probeId)).pipe(
        Effect.mapError(unavailable),
      ),
      strict,
    ).pipe(Effect.mapError(unavailable));
    const end = yield* readTime;
    if (!confirmed(probeId, pin, observed, reservation))
      return yield* changed();
    // Re-inspect the inventory and the durable owner binding after probing.
    const claim = yield* firstOwnerStatus;
    if (claim === "revoked") return yield* unavailable();
    const latest = yield* current(host);
    const now = yield* readTime;
    const elapsed = (yield* Clock.monotonicTimeNanos) - began;
    if (!samePin(pin, latest)) return yield* changed();
    if (
      !beforeDeadline(elapsed) ||
      !withinProbeWindow(observed, entered, start, end, now) ||
      (claim === "pending" &&
        (now < openedAt * 1000 || now >= expiresAt * 1000))
    )
      return yield* unavailable();
    return InstallationVerification.make({
      ...target,
      healthy: true,
      protected: true,
      selfManaged: true,
      claim,
    });
  },
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(unavailable()),
  }),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
