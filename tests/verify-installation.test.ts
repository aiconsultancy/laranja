import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Fiber, Deferred, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  claimFirstOwner,
  revokeFirstOwnerInvitation,
} from "../src/hosts/first-owner.ts";
import { InstallationError } from "../src/hosts/installation.ts";
import {
  InstallationVerifier,
  InstallationMeasurement,
  InstallationVerification,
  VerificationPin,
  verifyInstallation,
} from "../src/hosts/verify-installation.ts";
import { bootstrap, request } from "./first-owner-fixture.ts";
import { target, pin } from "./installation-fixture.ts";

type Has<T extends string, V extends Brand.Brand<T>> = V;
type Probe = typeof InstallationMeasurement.Type;
export type Contract = [
  Has<"InstallationProbeId", Probe["probeId"]>,
  Has<"InstallationVerificationEpoch", Probe["epoch"]>,
  Has<"InstallationCoordinatorDigest", Probe["serving"]["coordinatorDigest"]>,
  Has<"InstallationProbeTime", Probe["startedAt"]>,
];
const setup = Effect.fnUntraced(function* () {
  const instance = yield* bootstrap();
  const { reservation, now, layer } = instance;
  const clock = yield* TestClock.make();
  const at = now * 1000;
  yield* clock.setTime(at);
  const release = {
    account: target.account,
    host: target.host,
    version: target.version,
    plan: reservation.plan,
    cliDigest: pin.cliDigest,
    moduleDigest: "e".repeat(64),
    coordinatorDigest: "f".repeat(64),
    revision: "c".repeat(40),
    gatewayVersion: "12345678-0000-4000-8000-0123456789ab",
  };
  const expected = {
    epoch: 1,
    release,
    alternates: ["https://edge.example.org", "https://preview.example.org"],
  } satisfies typeof VerificationPin.Encoded;
  const { issuer, audience, provider } = reservation;
  const measurement = {
    probeId: "a".repeat(32),
    epoch: 1,
    startedAt: at,
    finishedAt: at,
    serving: release,
    health: {
      status: 200,
      api: "ready",
      dashboard: "ready",
      coordinator: "ready",
      gatewayVersion: release.gatewayVersion,
    },
    challenge: {
      anonymous: true,
      status: 302,
      application: { issuer, audience, provider, host: target.host },
    },
    denied: [
      {
        origin: expected.alternates[1],
        status: 403,
        verifiedPolicyDenial: true,
      },
      {
        origin: expected.alternates[0],
        status: 403,
        verifiedPolicyDenial: true,
      },
    ],
    project: { release, selfManaged: true, protected: true },
  } satisfies typeof InstallationMeasurement.Encoded;
  const run = (
    observed: object = measurement,
    current: () => unknown = () => expected,
    probe: typeof InstallationVerifier.Service.probe = (_, probeId) =>
      Effect.succeed({ ...observed, probeId }),
    services = layer(),
    timer: Clock.Clock = clock,
  ) =>
    verifyInstallation(target).pipe(
      Effect.provideService(InstallationVerifier, { current, probe }),
      Effect.provide(services),
      Effect.provideService(Clock.Clock, timer),
    );
  return { ...instance, at, clock, expected, measurement, run };
});

test("verify the protected install before and after the signed owner binds, returning only launcher fields", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, values, layer, login, measurement, expected, clock, at } =
        yield* setup();
      const original = [...values.entries()];
      const verified = yield* run();
      expect(verified).toMatchObject({
        ...target,
        protected: true,
        healthy: true,
        selfManaged: true,
        claim: "pending",
      });
      expect(Object.keys(verified).sort()).toEqual([
        "account",
        "claim",
        "healthy",
        "host",
        "owner",
        "protected",
        "selfManaged",
        "version",
      ]);
      expect([...values.entries()]).toEqual(original);
      const pinCodec = Schema.fromJsonString(VerificationPin);
      const observedCodec = Schema.fromJsonString(InstallationMeasurement);
      const decoded = yield* Schema.decodeEffect(InstallationMeasurement)(
        measurement,
      );
      const anchor = yield* Schema.decodeEffect(VerificationPin)(expected);
      expect(
        yield* Schema.decodeEffect(observedCodec)(
          yield* Schema.encodeEffect(observedCodec)(decoded),
        ),
      ).toEqual(decoded);
      expect(
        yield* Schema.decodeEffect(pinCodec)(
          yield* Schema.encodeEffect(pinCodec)(anchor),
        ),
      ).toEqual(anchor);
      yield* claimFirstOwner(request(yield* login())).pipe(
        Effect.provide(layer()),
      );
      const saved = [...values.entries()];
      yield* clock.setTime(at + 1000);
      const result = yield* run(
        {
          ...measurement,
          epoch: 2,
          startedAt: at + 1000,
          finishedAt: at + 1000,
        },
        () => ({ ...expected, epoch: 2 }),
      );
      expect(result.claim).toBe("claimed");
      const codec = Schema.fromJsonString(InstallationVerification);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(result),
        ),
      ).toEqual(result);
      expect([...values.entries()]).toEqual(saved);
    }).pipe(Effect.scoped),
  ));

test("reject substituted versions, bad probes, incomplete denial or wrong protected project", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, measurement, at } = yield* setup();
      const { serving, challenge, health, denied, project } = measurement;
      for (const patch of [
        { epoch: 2 },
        { startedAt: at - 1 },
        { finishedAt: at + 1 },
        { startedAt: at + 1 },
        { health: { ...health, status: 503 } },
        { health: { ...health, api: "down" } },
        { health: { ...health, coordinator: "down" } },
        { health: { ...health, dashboard: "down" } },
        {
          health: {
            ...health,
            gatewayVersion: "87654321-0000-4000-8000-0123456789ab",
          },
        },
        { challenge: { ...challenge, status: 200 } },
        { challenge: { ...challenge, anonymous: false } },
        {
          challenge: {
            ...challenge,
            application: { ...challenge.application, audience: "f".repeat(64) },
          },
        },
        { denied: [] },
        { denied: [denied[0]] },
        { denied: [denied[0], denied[0]] },
        { denied: [denied[0], { ...denied[1], status: 503 }] },
        { denied: [denied[0], { ...denied[1], verifiedPolicyDenial: false }] },
        {
          denied: [
            denied[0],
            { ...denied[1], origin: "https://other.example.org" },
          ],
        },
        { project: { ...project, protected: false } },
        { project: { ...project, selfManaged: false } },
        { secret: "unexpected" },
      ])
        expect(
          (yield* Effect.flip(run({ ...measurement, ...patch })))._tag,
        ).toBe("InstallationError");
      for (const patch of [
        { host: "other.example.org" },
        { account: "f".repeat(32) },
        { version: "v1.2.4" },
        { plan: "a".repeat(64) },
        { cliDigest: "f".repeat(64) },
        { moduleDigest: "f".repeat(64) },
        { coordinatorDigest: "d".repeat(64) },
        { revision: "e".repeat(40) },
        { gatewayVersion: "87654321-0000-4000-8000-0123456789ab" },
      ]) {
        const swapped = { ...serving, ...patch };
        for (const mismatch of [
          { serving: swapped },
          { project: { ...project, release: swapped } },
        ])
          expect(
            (yield* Effect.flip(run({ ...measurement, ...mismatch }))).reason,
          ).toBe("changed");
      }
    }).pipe(Effect.scoped),
  ));

test("a stale or incomplete operator pin, changing inventory and lost probe all block the launcher", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, measurement, expected, layer, complete, at, clock } =
        yield* setup();
      const { release, alternates } = expected;
      for (const patch of [
        { epoch: 0 },
        { alternates: [] },
        { alternates: [...alternates, alternates[0]] },
        { release: { ...release, plan: "b".repeat(64) } },
        { release: { ...release, cliDigest: "f".repeat(64) } },
      ])
        expect(
          (yield* Effect.flip(
            run(measurement, () => ({ ...expected, ...patch })),
          ))._tag,
        ).toBe("InstallationError");
      let inspections = 0;
      const changing = layer(undefined, undefined, () => {
        inspections++;
        return Effect.succeed(complete);
      });
      expect(
        (yield* Effect.flip(
          run(
            measurement,
            () => (inspections < 2 ? expected : { ...expected, epoch: 2 }),
            undefined,
            changing,
          ),
        )).reason,
      ).toBe("changed");
      expect(inspections).toBe(2);
      let count = 0;
      const services = layer(undefined, undefined, () =>
        Effect.succeed(
          ++count === 1 ? complete : { ...complete, journal: null },
        ),
      );
      expect(
        (yield* Effect.flip(run(undefined, undefined, undefined, services)))
          .reason,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(
          run(undefined, undefined, () =>
            Effect.fail(InstallationError.make({ reason: "evidence" })),
          ),
        )).reason,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(
          run(undefined, undefined, () =>
            clock.setTime(at + 30001).pipe(Effect.as(measurement)),
          ),
        )).reason,
      ).toBe("evidence");
    }).pipe(Effect.scoped),
  ));

test("revoked and expired pending invitations do not permit a link", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* setup();
      yield* revokeFirstOwnerInvitation.pipe(Effect.provide(first.operator()));
      expect((yield* Effect.flip(first.run())).reason).toBe("evidence");
      const second = yield* setup();
      const at = second.reservation.expiresAt * 1000;
      yield* second.clock.setTime(at);
      expect(
        (yield* Effect.flip(
          second.run({ ...second.measurement, startedAt: at, finishedAt: at }),
        )).reason,
      ).toBe("denied");
    }).pipe(Effect.scoped),
  ));

test("sanitize probe defects, pin failures and a stalled provider", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, clock, expected, layer, complete } = yield* setup();
      const detail = "private provider detail";
      const providerError = Object.assign(
        InstallationError.make({ reason: "release" }),
        {
          cause: new Error(detail),
          diagnostics: detail,
          message: detail,
        },
      );
      for (const failAt of [1, 2]) {
        let inspections = 0;
        const readers = layer(undefined, undefined, () =>
          ++inspections === failAt
            ? Effect.fail(providerError)
            : Effect.succeed(complete),
        );
        const refused = yield* Effect.flip(
          run(undefined, undefined, undefined, readers),
        );
        expect(refused.reason).toBe(failAt === 1 ? "release" : "unavailable");
        expect(refused).not.toBe(providerError);
        expect(refused.cause).toBeUndefined();
        expect(String(refused)).not.toContain(detail);
        expect(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            refused,
          ),
        ).not.toContain(detail);
      }
      const failure = () => {
        throw new Error("private provider detail");
      };
      let reads = 0;
      for (const result of [
        run(undefined, failure),
        run(undefined, () => (++reads === 1 ? expected : failure())),
        run(undefined, undefined, failure),
        run(undefined, undefined, () => Effect.die("private provider detail")),
      ]) {
        const error = yield* Effect.flip(result);
        expect(error.reason).toBe("evidence");
        expect(String(error)).not.toContain("private provider detail");
      }
      const started = yield* Deferred.make<void>();
      const slow = yield* run(undefined, undefined, () =>
        Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
      ).pipe(Effect.flip, Effect.forkChild);
      yield* Deferred.await(started);
      yield* clock.adjust("31 seconds");
      expect((yield* Fiber.join(slow)).reason).toBe("evidence");
    }).pipe(Effect.scoped),
  ));

test("even matching provider and project observations cannot substitute a foreign pin", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { expected, run, measurement } = yield* setup();
      let calls = 0;
      for (const patch of [
        { plan: "d".repeat(64) },
        { cliDigest: "f".repeat(64) },
        { host: "another.example.org" },
      ]) {
        const release = { ...expected.release, ...patch };
        const read = () => ({ ...expected, release });
        const probe = () => {
          calls++;
          return Effect.succeed({
            ...measurement,
            serving: release,
            project: { ...measurement.project, release },
          });
        };
        expect((yield* Effect.flip(run(undefined, read, probe))).reason).toBe(
          "changed",
        );
      }
      expect(calls).toBe(0);
      const origin = "https://" + target.host;
      const invalid = {
        ...measurement,
        denied: [{ ...measurement.denied[0], origin }],
      };
      expect(
        (yield* Effect.flip(
          run(invalid, () => ({ ...expected, alternates: [origin] })),
        )).reason,
      ).toBe("changed");
    }).pipe(Effect.scoped),
  ));

test("include initial inspection and synchronous final pin read even before a timeout can fire", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, at, layer, complete, expected, measurement, clock } =
        yield* setup();
      let elapsed = 0;
      const timer: Clock.Clock = {
        ...clock,
        sleep: () => Effect.never,
        currentTimeMillis: Effect.sync(() => at + elapsed),
        monotonicTimeNanos: Effect.sync(() => BigInt(elapsed) * 1_000_000n),
      };
      const services = layer(undefined, undefined, () => {
        elapsed = 29_990;
        return Effect.succeed(complete);
      });
      const current = () => {
        if (elapsed) elapsed += 11;
        return expected;
      };
      const observed = {
        ...measurement,
        startedAt: at + 29_990,
        finishedAt: at + 29_990,
      };
      expect(
        (yield* Effect.flip(run(observed, current, undefined, services, timer)))
          .reason,
      ).toBe("evidence");
      expect(elapsed).toBe(30_001);
    }).pipe(Effect.scoped),
  ));

test("two verifications in one tick cannot reuse a measurement", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { measurement, run } = yield* setup();
      let cached: typeof InstallationMeasurement.Encoded | undefined;
      const once: typeof InstallationVerifier.Service.probe = (_, probeId) => {
        cached ??= { ...measurement, probeId };
        return Effect.succeed(cached);
      };
      expect((yield* run(undefined, undefined, once)).healthy).toBe(true);
      expect((yield* Effect.flip(run(undefined, undefined, once))).reason).toBe(
        "changed",
      );
    }).pipe(Effect.scoped),
  ));
test("interruptions during probing or reinspection produce no launcher result", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, layer, complete } = yield* setup();
      let count = 0;
      const readers = layer(undefined, undefined, () =>
        ++count === 2 ? Effect.interrupt : Effect.succeed(complete),
      );
      for (const request of [
        run(undefined, undefined, () => Effect.interrupt),
        run(undefined, undefined, undefined, readers),
      ]) {
        const result = yield* Effect.exit(request);
        expect(result._tag).toBe("Failure");
      }
      expect(count).toBe(2);
    }).pipe(Effect.scoped),
  ));
