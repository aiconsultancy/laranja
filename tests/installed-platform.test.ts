import { expect, test } from "bun:test";
import { ok } from "node:assert";

import {
  type Brand,
  Context,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";
import type { JWTPayload } from "jose";

import {
  claimFirstOwner,
  firstOwnerSession,
  InvitationTime,
  OwnerControl,
  revokeFirstOwnerInvitation,
} from "../src/hosts/first-owner.ts";
import { InstallationError } from "../src/hosts/installation.ts";
import {
  InstallationVerifier,
  InstalledPlatform,
  InstalledPlatformQuery,
  readInstalledPlatform,
} from "../src/hosts/verify-installation.ts";
import { request } from "./first-owner-fixture.ts";
import { target } from "./installation-fixture.ts";
import { fresh, readReady, save } from "./provision-installation-fixture.ts";
import { handoff, install } from "./provision-owner-fixture.ts";
import { sign, trackedAccess } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type View = typeof InstalledPlatform.Type;
export type Contract = [
  Has<"ProductionEnvironment", typeof InstalledPlatformQuery.Type.scope>,
  Has<"ProductionEnvironment", View["scope"]>,
  Has<"InstallationVersion", View["version"]>,
  Has<"InstallationProbeTime", View["observedAt"]>,
];
const scope = "studio/laranja/production";
const platform = { scope, name: "Laranja", team: "Platform" } as const;
const origin = "https://" + target.host;
const resource = (token: string, url = origin) =>
  new Request(url, {
    headers: { Origin: url, "Cf-Access-Jwt-Assertion": token },
  });
const setup = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  pending = false,
) {
  const { original, now, login, clock, at } = yield* install(db);
  const instance = yield* handoff(db, original);
  const visitor = yield* Layer.build(instance.visitor);
  const token = yield* login(1);
  if (!pending)
    expect(
      yield* claimFirstOwner(request(token)).pipe(
        Effect.provideContext(visitor),
        at,
      ),
    ).toBe("claimed");
  const invitation = original.control.invitation;
  ok(invitation);
  const { reservation } = invitation;
  const { expected, measurement } = observedInstallation(
    reservation,
    now * 1000,
  );
  const probes = yield* Ref.make(0);
  const current = () => ({ ...expected, platform, epoch: instance.epoch() });
  const probe: typeof InstallationVerifier.Service.probe = (_, probeId) =>
    Effect.gen(function* () {
      yield* Ref.update(probes, (n) => n + 1);
      const time = yield* Clock.currentTimeMillis;
      return {
        ...measurement,
        probeId,
        epoch: instance.epoch(),
        startedAt: time,
        finishedAt: time,
        project: { ...measurement.project, platform },
      };
    });
  const signIn = (claims: JWTPayload = {}, subject = "owner") =>
    Effect.promise(() =>
      sign(subject, {
        email_verified: true,
        identity_provider_id: reservation.provider,
        auth_time: now - 1,
        iat: now,
        exp: now + 3600,
        ...claims,
      }),
    );
  const owner = OwnerControl.of({
    ...Context.get(visitor, OwnerControl),
    verify: trackedAccess,
  });
  const run = (
    caller = resource(token),
    query: unknown = { scope },
    changes: Partial<typeof InstallationVerifier.Service> = {},
    time = instance.time,
    timer: Clock.Clock = clock,
  ) =>
    readInstalledPlatform(caller, query).pipe(
      Effect.provideService(OwnerControl, owner),
      Effect.provideService(InvitationTime, time),
      Effect.provideService(InstallationVerifier, {
        current,
        probe,
        ...changes,
      }),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, timer),
    );
  const check = (input: Request) =>
    firstOwnerSession(input).pipe(
      Effect.provideService(OwnerControl, owner),
      Effect.provideContext(visitor),
      at,
    );
  return {
    check,
    run,
    token,
    signIn,
    now,
    instance,
    probes,
    current,
    probe,
    expected,
    clock,
    at,
    measurement,
  };
});
const refused = Effect.fnUntraced(function* (
  read: ReturnType<Effect.Success<ReturnType<typeof setup>>["run"]>,
) {
  const error = yield* Effect.flip(read);
  expect(error.reason).toBe("evidence");
});

test("a claimed owner sees a fresh protected Laranja project and public recovery instructions only", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, run, probes, clock } = yield* setup(db);
      const before = readReady(db);
      const view = yield* run();
      expect(yield* Schema.encodeEffect(InstalledPlatform)(view)).toEqual({
        ...platform,
        version: target.version,
        healthy: true,
        protected: true,
        observedAt: now * 1000,
        recovery:
          "If sign-in fails, contact the independent operator. Preserve Access and data. Restore a compatible version using the retained receipt, then verify sign-in and reconcile before resuming changes.",
      });
      const wire = Schema.fromJsonString(InstalledPlatform);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(view),
        ),
      ).toEqual(view);
      expect(readReady(db)).toEqual(before);
      yield* clock.setTime((now + 3) * 1000);
      expect((yield* run()).observedAt - view.observedAt).toBe(3000);
      expect(yield* Ref.get(probes)).toBe(2);
      expect(readReady(db).control.invitation?.record).toEqual(
        before.control.invitation?.record,
      );
      for (const patch of [
        { scope: "other/service/production" },
        { observedAt: 0 },
        { recovery: "operator token" },
        { version: "latest" },
      ])
        expect(
          Option.isNone(
            Schema.decodeUnknownOption(InstalledPlatform)({
              ...view,
              ...patch,
            }),
          ),
        ).toBe(true);
    }).pipe(Effect.scoped),
  ));

test("the read cannot accept, replace or revive an owner invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, instance, at, probes } = yield* setup(db, true);
      yield* refused(run());
      expect(readReady(db).control.invitation?.record.state).toBe("pending");
      const operator = yield* Layer.build(instance.recovery);
      yield* revokeFirstOwnerInvitation.pipe(
        Effect.provideContext(operator),
        at,
      );
      yield* refused(run());
      expect(readReady(db).control.invitation?.record.state).toBe("revoked");
      expect(yield* Ref.get(probes)).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("reject a different visitor, origin, provider, audience, stale sign-in or unbound scope before probing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { token, run, signIn, now, clock, probes, expected } =
        yield* setup(db);
      for (const jwt of [
        "malformed",
        yield* signIn({}, "other"),
        yield* Effect.promise(() => sign("")),
        yield* signIn({ email: "other@example.org" }),
        yield* signIn({ email_verified: false }),
        yield* signIn({ aud: ["a".repeat(64), "other"] }),
        yield* signIn({ identity_provider_id: "another" }),
        yield* signIn({ auth_time: now - 2 }),
        yield* signIn({ service_token_status: "active" }),
      ])
        yield* refused(run(resource(jwt)));
      yield* refused(run(request(token)));
      yield* refused(run(resource(token, "https://other.example.org")));
      for (const query of [
        { scope: "other/laranja/production" },
        { scope: "studio/laranja/preview" },
        { scope, version: "v1.0.0" },
        { scope, owner: target.owner },
      ])
        yield* refused(run(undefined, query));
      yield* refused(
        run(undefined, undefined, {
          current: () => ({ ...expected, epoch: 2 }),
        }),
      );
      yield* clock.setTime((now + 299) * 1000);
      yield* refused(run(resource(yield* signIn({ iat: now + 299 }))));
      expect(yield* Ref.get(probes)).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("uncertain health, stale evidence, project mismatch and changed pins cannot leak a previous observation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, measurement, current, now } = yield* setup(db);
      yield* run();
      const { project, health, serving } = measurement;
      const withProbe = (patch: object) =>
        run(undefined, undefined, {
          probe: (_, probeId) =>
            Effect.succeed({
              ...measurement,
              probeId,
              epoch: 2,
              project: { ...project, platform },
              ...patch,
            }),
        });
      expect((yield* withProbe({})).healthy).toBe(true);
      for (const patch of [
        { startedAt: now * 1000 - 1 },
        { health: { ...health, api: "down" } },
        { serving: { ...serving, version: "v9.9.9" } },
        { project },
        {
          project: {
            ...project,
            platform: { ...platform, scope: "another/laranja/production" },
          },
        },
        { project: { ...project, platform, protected: false } },
      ])
        yield* refused(withProbe(patch));
      let count = 0;
      yield* refused(
        run(undefined, undefined, {
          current: () => ({ ...current(), epoch: ++count + 1 }),
        }),
      );
      yield* refused(
        run(undefined, undefined, {
          probe: () =>
            Effect.fail(InstallationError.make({ reason: "changed" })),
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("an expired session and an owner change while the fresh probe is pending prevent disclosure", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, probe, signIn, now, clock } = yield* setup(db);
      const expires = now + 15;
      yield* refused(
        run(resource(yield* signIn({ exp: expires })), undefined, {
          probe: (...args) =>
            probe(...args).pipe(
              Effect.tap(() => clock.setTime(expires * 1000)),
            ),
        }),
      );
      yield* clock.setTime((now + 3) * 1000);
      yield* refused(run());
      yield* clock.setTime(expires * 1000);
      const saved = readReady(db);
      const invite = saved.control.invitation;
      ok(invite?.record.state === "claimed");
      const changed = {
        ...invite,
        record: { ...invite.record, boundAt: now + 1 },
      };
      yield* refused(
        run(undefined, undefined, {
          probe: (...args) =>
            probe(...args).pipe(
              Effect.tap(() =>
                Effect.sync(() =>
                  save(db, {
                    ...saved,
                    control: { ...saved.control, invitation: changed },
                  }),
                ),
              ),
            ),
        }),
      );
    }).pipe(Effect.scoped),
  ));

test("interrupting a probe does not return health or alter the owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run } = yield* setup(db);
      const entry = yield* Deferred.make<void>();
      const before = readReady(db);
      const pending = yield* run(undefined, undefined, {
        probe: () =>
          Deferred.succeed(entry, undefined).pipe(Effect.andThen(Effect.never)),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entry);
      yield* Fiber.interrupt(pending);
      expect(readReady(db)).toEqual(before);
    }).pipe(Effect.scoped),
  ));

test("a fresh owner sign-in still works after the original invitation expires", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, run, signIn, now } = yield* setup(db);
      const later = now + 1200;
      yield* clock.setTime(later * 1000);
      yield* refused(run());
      const freshToken = yield* signIn({
        auth_time: later,
        iat: later,
        nbf: later,
      });
      const result = yield* run(resource(freshToken));
      const wire = yield* Schema.encodeEffect(InstalledPlatform)(result);
      expect(wire.version).toBe(target.version);
      expect(wire.observedAt).toBe(later * 1000);
      db.run("INSERT INTO quarantine VALUES(1)");
      yield* refused(run(resource(freshToken)));
    }).pipe(Effect.scoped),
  ));

test("the owner check refuses each wrong request field, a different subject or a stale sign-in", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, check, token, clock, signIn } = yield* setup(db);
      const valid = resource(token);
      expect((yield* check(valid)).owner.state).toBe("claimed");
      const missing = resource(token);
      missing.headers.delete("Origin");
      const foreign = resource(token);
      foreign.headers.set("Origin", "https://other.example.org");
      for (const input of [
        new Request(valid, { method: "POST" }),
        missing,
        foreign,
        new Request(origin + "/other", { headers: valid.headers }),
        resource(yield* signIn({}, "other")),
      ]) {
        expect((yield* Effect.flip(check(input))).reason).toBe("denied");
      }
      yield* clock.setTime((now + 299) * 1000);
      expect((yield* Effect.flip(check(resource(token)))).reason).toBe(
        "denied",
      );
    }).pipe(Effect.scoped),
  ));

test("the owner clock sample refuses the exact assertion and sign-in cutoffs independently", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const expires of [30, 600]) {
        using db = fresh();
        const { now, check, signIn, clock, instance, at } = yield* setup(db);
        const token = yield* signIn({ exp: now + expires });
        const session = yield* check(resource(token));
        const sample = session.sample.pipe(
          Effect.provideService(InvitationTime, instance.time),
          at,
        );
        // The signed authentication time is one second before the claim.
        const deadline = (now + (expires === 30 ? 30 : 299)) * 1000;
        yield* clock.setTime(deadline - 1);
        expect(yield* sample).toBe(deadline - 1);
        yield* clock.setTime(deadline);
        expect((yield* Effect.flip(sample)).reason).toBe("denied");
      }
    }).pipe(Effect.scoped),
  ));

test("delivery requires the same pin, readiness and a nondecreasing clock within the checked second", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const change of [
        "stable",
        "before-epoch",
        "before-second",
        "epoch",
        "freeze",
        "rollback",
        "second",
        "assertion",
        "sign-in",
      ]) {
        using db = fresh();
        const { now, run, current, instance, clock, signIn } = yield* setup(db);
        const age = change === "sign-in" ? 298 : 0;
        yield* clock.setTime((now + age) * 1000 + 500);
        const token = yield* signIn({
          exp: now + age + (change === "assertion" ? 1 : 600),
        });
        let pins = 0;
        let sessions = 0;
        let offset = 0;
        let epoch = 0;
        const gate = InvitationTime.of({
          exclusive(run) {
            const final = pins === 2 && ++sessions === 2;
            if (final && change === "before-epoch") epoch++;
            if (final && change === "before-second") offset = 1000;
            const result = instance.time.exclusive(run);
            if (final) {
              if (change === "freeze")
                db.run("INSERT INTO quarantine VALUES(1)");
              if (change === "epoch") epoch++;
              if (change === "rollback") offset = -1;
              if (["second", "assertion", "sign-in"].includes(change))
                offset = 1000;
            }
            return result;
          },
        });
        const timer: Clock.Clock = {
          currentTimeMillis: clock.currentTimeMillis,
          currentTimeMillisUnsafe: () =>
            clock.currentTimeMillisUnsafe() + offset,
          currentTimeNanos: clock.currentTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) => clock.sleep(duration),
        };
        const read = run(
          resource(token),
          undefined,
          {
            current: () => {
              pins++;
              const pin = current();
              return { ...pin, epoch: pin.epoch + epoch };
            },
          },
          gate,
          timer,
        );
        if (change === "stable") expect((yield* read).healthy).toBe(true);
        else yield* refused(read);
        expect(sessions).toBe(2);
        expect(pins).toBe(change === "before-second" ? 2 : 3);
        if (offset > 0) yield* refused(run(resource(token)));
      }
    }).pipe(Effect.scoped),
  ));

test("an interrupted clock transaction during the owner read blocks a restarted journal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, instance } = yield* setup(db);
      const interrupted = InvitationTime.of({
        exclusive(run) {
          return instance.time.exclusive((advance) => {
            run(advance);
            throw new Error("interrupted before restoring readiness");
          });
        },
      });
      yield* refused(run(undefined, undefined, {}, interrupted));
      using restarted = db.reopen();
      expect(() => readReady(restarted)).toThrow();
      expect(restarted.query("SELECT ready FROM dispatch_ready").get()).toEqual(
        { ready: 0 },
      );
    }).pipe(Effect.scoped),
  ));
