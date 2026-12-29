import { randomBytes } from "node:crypto";

import { Clock, Context, Effect, Option, Redacted, Schema } from "effect";
import { decodeJwt } from "jose";

import { Policy, Principal } from "./access.ts";
import {
  InvitationWatermark,
  OwnerControl,
  OwnerRecord,
  verifiedFirstOwner,
} from "./first-owner.ts";
import { InstallationError } from "./installation.ts";
import {
  InstallationMeasurement,
  InstallationVerifier,
  InstalledPlatformQuery,
  VerificationPin,
  verifyInstallation,
} from "./verify-installation.ts";

const Role = Schema.Literals(["builder", "runner", "updater", "observer"]);
type Role = typeof Role.Type;
const { probeId, finishedAt: time } = InstallationMeasurement.fields;
const { scope } = InstalledPlatformQuery.fields;
const { epoch, release } = VerificationPin.fields;

// Canonical, non-secret provider references. Different labels for one
// credential or service must resolve to one identity before this check.
const Identity = Schema.Struct({
  principal: Principal.check(Schema.isPattern(/^service:[a-z0-9_-]+\.access$/)),
  credential: Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
    Schema.brand("InstallationCredentialId"),
  ),
});
const RoleAccess = Schema.Struct({
  ...Identity.fields,
  state: Schema.Literal("active"),
  expiresAt: time,
  holders: Schema.Tuple([Role]),
  scopes: Schema.Tuple([scope]),
  operations: Schema.Tuple([
    Schema.Literals(["build", "supervise", "recover", "observe"]),
  ]),
});
const required: Record<Role, (typeof RoleAccess.Type.operations)[0]> = {
  builder: "build",
  runner: "supervise",
  updater: "recover",
  observer: "observe",
};
export const InstallationIdentities = Schema.Struct({
  pin: VerificationPin,
  greatestSecond: InvitationWatermark,
  provisioner: Schema.Struct({
    ...Identity.fields,
    holders: Schema.Tuple([Schema.Literal("provisioner")]),
    scopes: Schema.Tuple([]),
    operations: Schema.Tuple([]),
  }),
  workload: Schema.Struct({
    ...Identity.fields,
    holders: Schema.Tuple([Schema.Literal("workload")]),
    scopes: Schema.Tuple([]),
    operations: Schema.Tuple([]),
  }),
  builder: RoleAccess,
  runner: RoleAccess,
  updater: RoleAccess,
  observer: RoleAccess,
}).check(
  Schema.makeFilter((registry) => {
    const all = [
      registry.provisioner,
      registry.workload,
      ...Role.literals.map((role) => registry[role]),
    ];
    return (
      new Set(all.map(({ principal }) => principal)).size === all.length &&
      new Set(all.map(({ credential }) => credential)).size === all.length &&
      Role.literals.every((role) => {
        const row = registry[role];
        return (
          row.holders[0] === role &&
          row.scopes[0] === registry.pin.platform?.scope &&
          row.operations[0] === required[role]
        );
      })
    );
  }),
);
const seconds = Schema.Int.check(Schema.isGreaterThan(0));
const Assertion = Schema.Struct({
  type: Schema.Literal("app"),
  sub: Schema.Literal(""),
  common_name: Schema.NonEmptyString,
  iss: Policy.fields.issuer,
  aud: Schema.Tuple([Policy.fields.audience]),
  iat: seconds,
  exp: seconds,
  nbf: Schema.optionalKey(seconds),
  probeId,
  role: Role,
  pin: VerificationPin,
  access: RoleAccess,
});

export const InstallationRoleReport = Schema.Struct({
  advisory: Schema.Literal(true),
  scope,
  version: release.fields.version,
  epoch,
  checkedAt: time,
  roles: Schema.Tuple([
    Schema.Literal("builder"),
    Schema.Literal("runner"),
    Schema.Literal("updater"),
    Schema.Literal("observer"),
  ]),
});

// Only the independent operator supplies this adapter. Each service proves
// possession to the provider separately. No workload or caller supplies facts,
// credentials or a policy and a report cannot grant any permission.
export class InstallationRoleVerifier extends Context.Service<
  InstallationRoleVerifier,
  {
    readonly current: () => unknown;
    readonly challenge: (
      role: Role,
      id: typeof probeId.Type,
    ) => Effect.Effect<Redacted.Redacted<string>, InstallationError>;
  }
>()("laranja/hosts/InstallationRoleVerifier") {}

const strict = { onExcessProperty: "error" } as const;
const unavailable = () => InstallationError.make({ reason: "evidence" });
const readRegistry = Schema.decodeUnknownOption(InstallationIdentities, strict);
const readPin = Schema.decodeUnknownOption(VerificationPin, strict);
const samePin = Schema.toEquivalence(VerificationPin);
const sameRegistry = Schema.toEquivalence(InstallationIdentities);
const sameOwner = Schema.toEquivalence(OwnerRecord);
const sameAccess = Schema.toEquivalence(RoleAccess);

// Include the readings inside both installation probes and Access checks.
// All concurrent challenges share this request's ordered observations.
function orderedClock(source: Clock.Clock): Clock.Clock {
  let latest: typeof time.Type | undefined;
  let previous: bigint | undefined;
  function wall(value: number) {
    const now = time.make(value);
    if (latest !== undefined && now < latest) throw unavailable();
    latest = now;
    return now;
  }
  function monotonic(now: bigint) {
    if (typeof now !== "bigint" || (previous !== undefined && now < previous))
      throw unavailable();
    previous = now;
    return now;
  }
  return {
    currentTimeMillis: Effect.map(source.currentTimeMillis, wall),
    currentTimeMillisUnsafe: () => wall(source.currentTimeMillisUnsafe()),
    currentTimeNanos: source.currentTimeNanos,
    currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
    monotonicTimeNanos: Effect.map(source.monotonicTimeNanos, monotonic),
    monotonicTimeNanosUnsafe: () =>
      monotonic(source.monotonicTimeNanosUnsafe()),
    sleep: (duration) => source.sleep(duration),
  };
}

const checkRoles = Effect.gen(function* () {
  const clock = yield* Clock.Clock;
  const sample = () => time.make(clock.currentTimeMillisUnsafe());
  const entered = sample();
  const began = clock.monotonicTimeNanosUnsafe();
  const roles = yield* InstallationRoleVerifier;
  const verifier = yield* InstallationVerifier;
  const { verify } = yield* OwnerControl;
  const owner = yield* verifiedFirstOwner;
  if (owner.state !== "claimed") return yield* unavailable();
  const { target, issuer, audience } = owner.reservation;
  const registry = Option.getOrUndefined(readRegistry(roles.current()));
  if (
    !registry?.pin.platform ||
    registry.greatestSecond < owner.boundAt ||
    entered < registry.greatestSecond * 1000
  )
    return yield* unavailable();
  const { pin } = registry;
  const { platform } = registry.pin;
  const pinned = () =>
    Option.exists(readPin(verifier.current()), (latest) =>
      samePin(pin, latest),
    );
  const current = () =>
    Option.exists(readRegistry(roles.current()), (latest) =>
      sameRegistry(registry, latest),
    ) && pinned();
  const valid = (now: typeof time.Type) =>
    now - entered < 30_000 &&
    Role.literals.every((role) => registry[role].expiresAt > now);
  const installed = verifyInstallation(target).pipe(
    Effect.provideService(InstallationVerifier, {
      current: () => (pinned() ? pin : undefined),
      probe: verifier.probe,
    }),
  );
  if (!valid(entered) || (yield* installed).claim !== "claimed")
    return yield* unavailable();
  const policy = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))({
    issuer,
    audience,
    members: [],
    grants: [],
  });
  const sessions = yield* Effect.forEach(
    Role.literals,
    (role) =>
      Effect.gen(function* () {
        if (!current()) return yield* unavailable();
        const start = sample();
        if (!valid(start)) return yield* unavailable();
        const id = probeId.make(randomBytes(16).toString("hex"));
        const token = Redacted.value(yield* roles.challenge(role, id));
        if (token.trim() !== token || token.includes(","))
          return yield* unavailable();
        const actor = yield* verify(
          policy,
          new Request("https://" + target.host, {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
        );
        // Decode the exact, immutable assertion after Access authentication.
        const claims = yield* Schema.decodeUnknownEffect(Assertion)(
          yield* Effect.try({
            try: () => decodeJwt(token),
            catch: unavailable,
          }),
          strict,
        );
        const checked = sample();
        if (
          !valid(checked) ||
          claims.iat < Math.floor(start / 1000) ||
          claims.exp - claims.iat > 30 ||
          claims.exp * 1000 > registry[role].expiresAt ||
          !actor.sessionActiveAt(checked) ||
          actor.principal !== registry[role].principal ||
          claims.role !== role ||
          claims.probeId !== id ||
          !samePin(pin, claims.pin) ||
          !sameAccess(registry[role], claims.access)
        )
          return yield* unavailable();
        return actor.sessionActiveAt;
      }),
    { concurrency: 4 },
  );
  if (
    (yield* installed).claim !== "claimed" ||
    !sameOwner(owner, yield* verifiedFirstOwner) ||
    !current()
  )
    return yield* unavailable();
  const now = sample();
  const elapsed = clock.monotonicTimeNanosUnsafe() - began;
  if (
    !valid(now) ||
    elapsed >= 30_000_000_000n ||
    sessions.some((active) => !active(now))
  )
    return yield* unavailable();
  return InstallationRoleReport.make({
    advisory: true,
    scope: platform.scope,
    version: pin.release.version,
    epoch: pin.epoch,
    checkedAt: now,
    roles: Role.literals,
  });
});

export const verifyInstallationRoles = Effect.flatMap(Clock.Clock, (source) =>
  Effect.provideService(checkRoles, Clock.Clock, orderedClock(source)),
).pipe(
  Effect.timeoutOrElse({
    duration: "30 seconds",
    orElse: () => Effect.fail(unavailable()),
  }),
  Effect.mapError(unavailable),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
