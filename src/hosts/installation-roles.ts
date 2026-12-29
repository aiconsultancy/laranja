import { randomBytes } from "node:crypto";

import { Clock, Context, Effect, Option, Redacted, Schema } from "effect";
import { customFetch, decodeJwt, type RemoteJWKSetOptions } from "jose";

import { Policy, Principal, verifier as accessVerifier } from "./access.ts";
import {
  InvitationWatermark,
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
    readonly fetchKeys: NonNullable<RemoteJWKSetOptions[typeof customFetch]>;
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
function orderedClock(source: Clock.Clock) {
  // A pending invitation samples wall time inside its durable transaction.
  // Never throw on a bad reading and strand that transaction without readiness.
  let ordered = true;
  let latest: typeof time.Type | undefined;
  let latestNanos: bigint | undefined;
  let previous: bigint | undefined;
  const isTime = Schema.is(time);
  function wall(value: number) {
    if (!isTime(value) || (latest !== undefined && value < latest))
      ordered = false;
    else latest = value;
    return value;
  }
  function wallNanos(value: bigint) {
    // Both wall APIs use Unix time. Keep submillisecond ordering between
    // precise samples, comparing only whole milliseconds across APIs.
    if (
      typeof value !== "bigint" ||
      (latestNanos !== undefined && value < latestNanos)
    )
      ordered = false;
    else {
      latestNanos = value;
      wall(Number(value / 1_000_000n));
    }
    return value;
  }
  function monotonic(now: bigint) {
    ordered &&=
      typeof now === "bigint" && (previous === undefined || now >= previous);
    previous = now;
    return now;
  }
  const clock: Clock.Clock = {
    currentTimeMillis: Effect.map(source.currentTimeMillis, wall),
    currentTimeMillisUnsafe: () => wall(source.currentTimeMillisUnsafe()),
    currentTimeNanos: Effect.map(source.currentTimeNanos, wallNanos),
    currentTimeNanosUnsafe: () => wallNanos(source.currentTimeNanosUnsafe()),
    monotonicTimeNanos: Effect.map(source.monotonicTimeNanos, monotonic),
    monotonicTimeNanosUnsafe: () =>
      monotonic(source.monotonicTimeNanosUnsafe()),
    sleep: (duration) => source.sleep(duration),
  };
  return { clock, ordered: () => ordered };
}

const claimedOwner = Effect.fnUntraced(function* (
  expected?: typeof OwnerRecord.Type,
) {
  const owner = yield* verifiedFirstOwner;
  if (owner.state !== "claimed" || (expected && !sameOwner(expected, owner)))
    return yield* unavailable();
  return owner;
});

const checkRoles = Effect.fnUntraced(function* (
  ordered: () => boolean,
  expectedOwner?: typeof OwnerRecord.Type,
) {
  const clock = yield* Clock.Clock;
  const sample = () => time.make(clock.currentTimeMillisUnsafe());
  const began = clock.monotonicTimeNanosUnsafe();
  // Let a pending owner's first wall reading happen inside InvitationTime.
  // A rollback must not erase a deadline observed before the journal read.
  const roles = yield* InstallationRoleVerifier;
  const verifier = yield* InstallationVerifier;
  const owner = yield* claimedOwner(expectedOwner);
  const { fetchKeys } = roles;
  if (typeof fetchKeys !== "function") return yield* unavailable();
  const enteredNanos = clock.currentTimeNanosUnsafe();
  const entered = time.make(Number(enteredNanos / 1_000_000n));
  // The host supplies only trusted keys. JOSE must sample the same ordered
  // clock as both installation probes and the other concurrent assertions.
  const verify = accessVerifier(
    { [customFetch]: fetchKeys.bind(roles) },
    "tracked",
  );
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
    ordered() &&
    now - entered < 30_000 &&
    Role.literals.every((role) => registry[role].expiresAt > now);
  const installed = verifyInstallation(target).pipe(
    Effect.provideService(InstallationVerifier, {
      current: () => (pinned() ? pin : undefined),
      probe: (target, id) => verifier.probe(target, id),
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
  if ((yield* installed).claim !== "claimed") return yield* unavailable();
  // Observe before rechecking the complete owner, inventory and epoch.
  // The result speaks only for that instant.
  const checkedAt = sample();
  if (!sameOwner(owner, yield* verifiedFirstOwner) || !current())
    return yield* unavailable();
  // Bracket the separate delivery sample. The entire interval must fit
  // inside the elapsed deadline, even when a synchronous read stalls.
  const before = clock.monotonicTimeNanosUnsafe();
  const delivery = sample();
  const after = clock.monotonicTimeNanosUnsafe();
  const elapsed = after - began;
  if (elapsed >= 30_000_000_000n) return yield* unavailable();
  // Conservatively allow for the entire sampling gap at millisecond
  // precision when checking absolute credential and token expiry.
  // Add before truncating so a slow wall clock cannot hide an expiry
  // crossed by the fractional milliseconds of entry and elapsed time.
  const latest = time.make(
    Math.max(
      delivery + Number((after - before + 999_999n) / 1_000_000n),
      Number((enteredNanos + elapsed) / 1_000_000n),
    ),
  );
  if (
    !valid(latest) ||
    sessions.some((active) => !active(checkedAt) || !active(latest))
  )
    return yield* unavailable();
  return InstallationRoleReport.make({
    advisory: true,
    scope: platform.scope,
    version: pin.release.version,
    epoch: pin.epoch,
    checkedAt,
    roles: Role.literals,
  });
});

// Retained evidence can only narrow the existing live owner check.
export const verifyInstallationRolesFor = (
  expectedOwner?: typeof OwnerRecord.Type,
) =>
  Effect.flatMap(Clock.Clock, (source) => {
    const { clock, ordered } = orderedClock(source);
    return Effect.provideService(
      checkRoles(ordered, expectedOwner),
      Clock.Clock,
      clock,
    );
  }).pipe(
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () => Effect.fail(unavailable()),
    }),
    Effect.mapError(unavailable),
    Effect.catchDefect(() => Effect.fail(unavailable())),
  );

export const verifyInstallationRoles = verifyInstallationRolesFor();
