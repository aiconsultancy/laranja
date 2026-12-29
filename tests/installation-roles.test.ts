import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { randomBytes } from "node:crypto";

import {
  type Brand,
  Clock,
  Deferred,
  Effect,
  Fiber,
  Layer,
  Redacted,
  Schema,
} from "effect";
import type { JWTPayload } from "jose";

import {
  claimFirstOwner,
  InvitationWatermark,
} from "../src/hosts/first-owner.ts";
import {
  InstallationIdentities,
  InstallationRoleVerifier,
  InstallationRoleReport,
  verifyInstallationRoles,
} from "../src/hosts/installation-roles.ts";
import { InstallationError } from "../src/hosts/installation.ts";
import { InstallationVerifier } from "../src/hosts/verify-installation.ts";
import { request } from "./first-owner-fixture.ts";
import { target } from "./installation-fixture.ts";
import { fresh, readReady } from "./provision-installation-fixture.ts";
import { handoff, install } from "./provision-owner-fixture.ts";
import { sign, signingKeys } from "./site-fixture.ts";
import { observedInstallation } from "./verify-installation-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Report = typeof InstallationRoleReport.Type;
type Verifier = typeof InstallationRoleVerifier.Service;
type Role = Parameters<Verifier["challenge"]>[0];
export type Contract = [
  Has<
    "InstallationCredentialId",
    typeof InstallationIdentities.Type.builder.credential
  >,
  Has<"ProductionEnvironment", Report["scope"]>,
  Has<"InstallationVerificationEpoch", Report["epoch"]>,
  Has<"InstallationProbeId", Parameters<Verifier["challenge"]>[1]>,
];
const scope = "studio/laranja/production";
const platform = { scope, name: "Laranja", team: "Platform" } as const;
const roles = ["builder", "runner", "updater", "observer"] as const;
const setup = Effect.fnUntraced(function* (
  db: ReturnType<typeof fresh>,
  pending = false,
) {
  const { original, now, login, clock, at } = yield* install(db);
  const instance = yield* handoff(db, original);
  const visitor = yield* Layer.build(instance.visitor);
  if (!pending)
    expect(
      yield* claimFirstOwner(request(yield* login(1))).pipe(
        Effect.provideContext(visitor),
        at,
      ),
    ).toBe("claimed");
  const invitation = readReady(db).control.invitation;
  ok(invitation);
  const { expected, measurement } = observedInstallation(
    invitation.reservation,
    now * 1000,
  );
  const current = () => ({ ...expected, platform, epoch: instance.epoch() });
  const pin = current();
  const probe: typeof InstallationVerifier.Service.probe = (_, probeId) =>
    Effect.map(Clock.currentTimeMillis, (time) => ({
      ...measurement,
      probeId,
      epoch: instance.epoch(),
      startedAt: time,
      finishedAt: time,
      project: { ...measurement.project, platform },
    }));
  const access = (
    role: Role,
    operation: "build" | "supervise" | "recover" | "observe",
  ) =>
    ({
      principal: "service:" + role + ".access",
      credential: String(roles.indexOf(role) + 1).repeat(32),
      holders: [role],
      scopes: [scope],
      operations: [operation],
      state: "active",
      expiresAt: (now + 120) * 1000,
    }) as const;
  const inventory = {
    pin,
    greatestSecond: invitation.greatestSecond,
    provisioner: {
      principal: "service:bootstrap.access",
      credential: "a".repeat(32),
      holders: ["provisioner"],
      scopes: [],
      operations: [],
    },
    workload: {
      principal: "service:web.access",
      credential: "b".repeat(32),
      holders: ["workload"],
      scopes: [],
      operations: [],
    },
    builder: access("builder", "build"),
    runner: access("runner", "supervise"),
    updater: access("updater", "recover"),
    observer: access("observer", "observe"),
  } as const satisfies typeof InstallationIdentities.Encoded;
  // Resolve the synthetic secret at the issuer. Caller labels never select the
  // signed principal or the actual grants. Only public IDs enter assertions.
  const secrets = new Map(
    roles.map(
      (role) => [role, Redacted.make(randomBytes(32).toString("hex"))] as const,
    ),
  );
  const provider = new Map(
    [...secrets].map(
      ([role, secret]) => [Redacted.value(secret), role] as const,
    ),
  );
  const calls: {
    role: Role;
    id: Parameters<Verifier["challenge"]>[1];
    response: Redacted.Redacted<string>;
  }[] = [];
  const challenge =
    (
      use: (role: Role) => Role,
      patch: JWTPayload = {},
    ): Verifier["challenge"] =>
    (requested, id) =>
      Effect.gen(function* () {
        const credential = secrets.get(use(requested));
        const role = credential && provider.get(Redacted.value(credential));
        if (!role) return yield* InstallationError.make({ reason: "evidence" });
        const response = Redacted.make(
          yield* Effect.promise(() =>
            sign("", {
              common_name: role + ".access",
              iat: now,
              exp: now + 30,
              role,
              probeId: id,
              pin,
              access: inventory[role],
              ...patch,
            }),
          ),
        );
        calls.push({ role, id, response });
        return response;
      });
  const prove = challenge((role) => role);
  const fetchKeys: Verifier["fetchKeys"] = async (url) => {
    expect(url).toBe(invitation.reservation.issuer + "/cdn-cgi/access/certs");
    return Response.json(signingKeys);
  };
  const run = (
    changes: Partial<Verifier> = {},
    installation: Partial<typeof InstallationVerifier.Service> = {},
    source: Clock.Clock = clock,
  ) =>
    verifyInstallationRoles.pipe(
      Effect.provideService(InstallationVerifier, {
        current,
        probe,
        ...installation,
      }),
      Effect.provideService(InstallationRoleVerifier, {
        current: () => ({
          ...inventory,
          greatestSecond: readReady(db).control.invitation?.greatestSecond,
        }),
        fetchKeys,
        challenge: prove,
        ...changes,
      }),
      Effect.provideContext(visitor),
      Effect.provideService(Clock.Clock, source),
    );
  return {
    calls,
    run,
    challenge,
    prove,
    inventory,
    now,
    probe,
    pin,
    clock,
    original,
    login,
    at,
    fetchKeys,
  };
});
const refused = Effect.fnUntraced(function* (
  read: ReturnType<Effect.Success<ReturnType<typeof setup>>["run"]>,
) {
  expect((yield* Effect.flip(read)).reason).toBe("evidence");
});

test("four distinct service challenges after a signed claim leave the pinned installer unchanged", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, inventory, calls, now, pin, prove } = yield* setup(db);
      const before = readReady(db);
      const decoded = yield* Schema.decodeEffect(InstallationIdentities)(
        inventory,
      );
      expect(
        yield* Schema.encodeEffect(InstallationIdentities)(decoded),
      ).toEqual(inventory);
      const report = yield* run();
      expect(
        yield* Schema.encodeEffect(InstallationRoleReport)(report),
      ).toEqual({
        scope,
        advisory: true,
        roles,
        version: target.version,
        epoch: pin.epoch,
        checkedAt: now * 1000,
      });
      const wire = Schema.fromJsonString(InstallationRoleReport);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(report),
        ),
      ).toEqual(report);
      expect(calls.map((c) => c.role).sort()).toEqual([...roles].sort());
      const cached = calls.find((c) => c.role === "builder");
      ok(cached);
      yield* run();
      expect(new Set(calls.map((c) => c.id)).size).toBe(8);
      yield* refused(
        run({
          challenge: (role, id) =>
            role === "builder"
              ? Effect.succeed(cached.response)
              : prove(role, id),
        }),
      );
      expect(readReady(db)).toEqual(before);
    }).pipe(Effect.scoped),
  ));

test("an unclaimed installation cannot challenge a service", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, calls, now } = yield* setup(db, true);
      const before = readReady(db).control.invitation;
      ok(before);
      yield* refused(run());
      expect(calls).toHaveLength(0);
      expect(before.record.state).toBe("pending");
      expect(before.greatestSecond).toBeLessThan(now);
      expect(readReady(db).control.invitation).toEqual({
        ...before,
        greatestSecond: InvitationWatermark.make(now),
      });
    }).pipe(Effect.scoped),
  ));

test("preflight refuses effective aliases, excessive grants, stale pins and workload access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, calls, inventory, now, pin } = yield* setup(db);
      const { builder, runner, observer, provisioner, workload } = inventory;
      for (const other of [runner, observer, workload, provisioner]) {
        for (const clash of [
          { principal: other.principal },
          { credential: other.credential },
        ]) {
          yield* refused(
            run({
              current: () => ({
                ...inventory,
                builder: { ...builder, ...clash },
              }),
            }),
          );
        }
      }
      for (const patch of [
        { pin: { ...pin, epoch: pin.epoch + 1 } },
        { pin: { ...pin, platform: undefined } },
        {
          provisioner: { ...provisioner, holders: ["provisioner", "workload"] },
        },
        { updater: undefined },
        { greatestSecond: now - 1 },
        { greatestSecond: undefined },
        ...["workload", "provisioner"].flatMap((key) => {
          const identity = key === "workload" ? workload : provisioner;
          return [
            { [key]: { ...identity, scopes: [scope] } },
            { [key]: { ...identity, operations: ["recover"] } },
            { [key]: { ...identity, operations: undefined } },
          ];
        }),
        ...[
          { credential: "label" },
          { principal: "service:Builder.access" },
          { state: "revoked" },
          { expiresAt: now * 1000 },
          { scopes: ["other/laranja/production"] },
          { holders: ["builder", "workload"] },
          { holders: ["runner"] },
          { operations: ["supervise"] },
          { operations: ["build", "recover"] },
          { delegated: true },
        ].map((changes) => ({ builder: { ...builder, ...changes } })),
      ])
        yield* refused(run({ current: () => ({ ...inventory, ...patch }) }));
      expect(calls).toHaveLength(0);
    }).pipe(Effect.scoped),
  ));

test("each role proves possession, pin, freshness and exact access independently", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, inventory, now, challenge, pin, prove } = yield* setup(db);
      for (const role of roles) {
        const other = role === "runner" ? "updater" : "runner";
        yield* refused(
          run({
            challenge: challenge((requested) =>
              requested === role ? other : requested,
            ),
          }),
        );
      }
      for (const patch of [
        { common_name: "web.access" },
        { role: "builder" },
        { iss: "https://other.cloudflareaccess.com" },
        { aud: ["0".repeat(64)] },
        { iat: now - 1, exp: now + 29 },
        { exp: now + 31 },
        { exp: now + 121 },
        { exp: now },
        { nbf: now + 1 },
        {
          pin: {
            ...pin,
            release: { ...pin.release, moduleDigest: "1".repeat(64) },
          },
        },
        { pin: { ...pin, epoch: pin.epoch + 1 } },
        { probeId: "0".repeat(32) },
        {
          access: {
            ...inventory.runner,
            credential: inventory.provisioner.credential,
          },
        },
        { access: { ...inventory.runner, state: "revoked" } },
        {
          access: { ...inventory.runner, operations: ["supervise", "observe"] },
        },
        { access: { ...inventory.runner, delegated: true } },
      ]) {
        const bad = challenge((role) => role, patch);
        const good = challenge((role) => role);
        yield* refused(
          run({
            challenge: (role, id) => (role === "runner" ? bad : good)(role, id),
          }),
        );
      }
      // Preserve the exact signed header and payload but change one
      // base64url character inside the signature.
      yield* refused(
        run({
          challenge: (role, id) =>
            prove(role, id).pipe(
              Effect.map((response) => {
                if (role !== "runner") return response;
                const token = Redacted.value(response);
                const start = token.lastIndexOf(".") + 1;
                return Redacted.make(
                  token.slice(0, start) +
                    (token[start] === "A" ? "B" : "A") +
                    token.slice(start + 1),
                );
              }),
            ),
        }),
      );
      yield* refused(
        run({ challenge: () => Effect.succeed(Redacted.make("invalid")) }),
      );
      yield* refused(run({ challenge: () => Effect.die("private failure") }));
    }).pipe(Effect.scoped),
  ));

test.each([
  "stable",
  "revoked",
  "changed",
  "epoch",
  "freeze",
  "expired",
  "owner",
] as const)("recheck after all four short-lived responses (%s)", (change) =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { calls, run, now, clock, inventory, pin, challenge, probe } =
        yield* setup(db);
      let measured = false;
      const finalProbe: typeof probe = (target, id) =>
        Effect.gen(function* () {
          const result = yield* probe(target, id);
          if (calls.length === 4) {
            measured = true;
            if (change === "owner")
              db.run(
                "UPDATE installation SET data=json_set(data,'$.control.invitation.record.authenticatedAt',?)",
                [now - 2],
              );
            if (change === "freeze") db.run("INSERT INTO quarantine VALUES(1)");
            if (change === "expired") yield* clock.setTime((now + 1) * 1000);
          }
          return result;
        });
      const result = run(
        {
          current: () => {
            if (measured && change === "revoked")
              return {
                ...inventory,
                observer: { ...inventory.observer, state: "revoked" },
              };
            if (measured && change === "changed")
              return {
                ...inventory,
                observer: {
                  ...inventory.observer,
                  expiresAt: (now + 10) * 1000,
                },
              };
            return inventory;
          },
          challenge: challenge((role) => role, { exp: now + 1 }),
        },
        {
          current: () =>
            measured && change === "epoch"
              ? { ...pin, epoch: pin.epoch + 1 }
              : pin,
          probe: finalProbe,
        },
      );
      if (change === "stable") expect((yield* result).roles).toEqual(roles);
      else yield* refused(result);
      if (change === "owner") {
        const retained = readReady(db).control.invitation?.record;
        ok(retained?.state === "claimed");
        expect(Number(retained.authenticatedAt)).toBe(now - 2);
      }
      expect(measured).toBe(true);
      expect(calls).toHaveLength(4);
    }).pipe(Effect.scoped),
  ),
);

test("an unanswered challenge expires without a partial result or a write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, clock, now, prove } = yield* setup(db);
      const before = readReady(db);
      const entry = yield* Deferred.make<void>();
      const pending = yield* run({
        challenge: (role, id) =>
          role === "observer"
            ? Deferred.succeed(entry, undefined).pipe(
                Effect.andThen(Effect.never),
              )
            : prove(role, id),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(entry);
      yield* clock.setTime((now + 30) * 1000);
      yield* pending.pipe(Fiber.join, refused);
      expect(readReady(db)).toEqual(before);
    }).pipe(Effect.scoped),
  ));

function sampledClock(
  clock: Clock.Clock,
  wall: () => number,
  monotonic = () => clock.monotonicTimeNanosUnsafe(),
) {
  const nanos = () => BigInt(wall()) * 1_000_000n;
  return {
    currentTimeMillis: Effect.sync(wall),
    currentTimeMillisUnsafe: wall,
    currentTimeNanos: Effect.sync(nanos),
    currentTimeNanosUnsafe: nanos,
    monotonicTimeNanos: Effect.sync(monotonic),
    monotonicTimeNanosUnsafe: monotonic,
    sleep: (duration) => clock.sleep(duration),
  } satisfies Clock.Clock;
}

test.each([1, 31_000])(
  "a pending clock rollback of %i ms leaves the same invitation claimable after restart",
  (step) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { clock, now, run, calls, original, login, at } = yield* setup(
          db,
          true,
        );
        const before = readReady(db).control.invitation;
        ok(before);
        let readings = 0;
        const source = sampledClock(
          clock,
          () => now * 1000 - (++readings === 1 ? 0 : step),
        );
        yield* refused(run({}, {}, source));
        expect(readings).toBeGreaterThan(1);
        expect(calls).toHaveLength(0);
        using restarted = db.reopen();
        expect(readReady(restarted).control.invitation).toEqual({
          ...before,
          greatestSecond: InvitationWatermark.make(
            Math.max(
              before.greatestSecond,
              Math.floor((now * 1000 - step) / 1000),
            ),
          ),
        });
        const instance = yield* handoff(restarted, original);
        expect(
          yield* claimFirstOwner(request(yield* login(1))).pipe(
            Effect.provide(instance.visitor),
            at,
          ),
        ).toBe("claimed");
        expect(readReady(restarted).control.invitation?.record.state).toBe(
          "claimed",
        );
      }).pipe(Effect.scoped),
    ),
);

test.each(["first", "last"] as const)(
  "a clock rollback after the %s installation check cannot hide expiry",
  (stage) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, now, clock, probe, inventory, calls, challenge } =
          yield* setup(db);
        const initial = now * 1000;
        const expiry = initial + 1000;
        let wall = initial;
        let observed = false;
        let rolledBack = false;
        const sample = () => {
          if (wall === expiry) observed = true;
          return wall;
        };
        const source = sampledClock(clock, sample);
        yield* refused(
          run(
            {
              current: () => {
                if (observed) {
                  rolledBack = true;
                  wall = initial;
                }
                return inventory;
              },
              challenge: challenge((role) => role, { exp: now + 1 }),
            },
            {
              probe: (target, id) =>
                probe(target, id).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      if (calls.length === (stage === "first" ? 0 : 4))
                        wall = expiry;
                    }),
                  ),
                ),
            },
            source,
          ),
        );
        expect(observed).toBe(true);
        expect(rolledBack).toBe(true);
        expect(calls).toHaveLength(stage === "first" ? 0 : 4);
      }).pipe(Effect.scoped),
    ),
);

test.each(["effect", "unsafe", "same millisecond", "nanos reversal"] as const)(
  "a final probe cannot hide an assertion deadline via wall nanos (%s)",
  (sample) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, now, clock, probe, calls, challenge, prove } =
          yield* setup(db);
        const initial = BigInt(now) * 1_000_000_000n;
        const expected =
          initial +
          (sample === "effect" || sample === "unsafe"
            ? 1_000_000_000n
            : 999_999n);
        const short = challenge((role) => role, { exp: now + 1 });
        let nanos = initial;
        let observed: bigint | undefined;
        let restored: number | undefined;
        const source = {
          ...sampledClock(clock, () => now * 1000),
          currentTimeNanos: Effect.sync(() => nanos),
          currentTimeNanosUnsafe: () => nanos,
        };
        const check = run(
          {
            challenge: (role, id) =>
              role === "builder" ? short(role, id) : prove(role, id),
          },
          {
            probe: (target, id) =>
              Effect.gen(function* () {
                const result = yield* probe(target, id);
                if (calls.length !== 4) return result;
                const current = yield* Clock.Clock;
                nanos = expected;
                observed =
                  sample === "unsafe"
                    ? current.currentTimeNanosUnsafe()
                    : yield* Clock.currentTimeNanos;
                // The next wall reading is back in the original millisecond.
                restored = yield* Clock.currentTimeMillis;
                if (sample === "nanos reversal") {
                  nanos--;
                  current.currentTimeNanosUnsafe();
                }
                return result;
              }),
          },
          source,
        );
        if (sample === "same millisecond")
          expect((yield* check).roles).toEqual(roles);
        else yield* refused(check);
        expect(observed).toBe(expected);
        expect(restored).toBe(now * 1000);
        expect(calls).toHaveLength(4);
      }).pipe(Effect.scoped),
    ),
);

test.each(["probe", "keys"] as const)(
  "retain the %s adapter receiver during role verification",
  (method) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, pin, probe, fetchKeys, prove } = yield* setup(db);
        const current = () => pin;
        const report = yield* run(
          method === "keys"
            ? {
                fetchKeys(...args) {
                  expect(this.challenge).toBe(prove);
                  return fetchKeys(...args);
                },
              }
            : {},
          method === "probe"
            ? {
                current,
                probe(target, id) {
                  expect(this.current).toBe(current);
                  return probe(target, id);
                },
              }
            : {},
        );
        expect(report.roles).toEqual(roles);
      }).pipe(Effect.scoped),
    ),
);

test("a claimed owner's later durable observation prevents challenges after a clock reversal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, calls, now } = yield* setup(db);
      db.run("UPDATE installation SET greatest=?", [now + 1]);
      const prior = readReady(db);
      yield* refused(run());
      expect(calls).toHaveLength(0);
      expect(readReady(db)).toEqual(prior);
    }).pipe(Effect.scoped),
  ));

test("revoked owner invitations do not permit any service challenge", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, calls } = yield* setup(db, true);
      db.run(
        "UPDATE installation SET data=json_set(data,'$.control.invitation.record.state','revoked')",
      );
      const prior = readReady(db);
      expect(prior.control.invitation?.record.state).toBe("revoked");
      yield* refused(run());
      expect(calls).toHaveLength(0);
      expect(readReady(db)).toEqual(prior);
    }).pipe(Effect.scoped),
  ));

test.each(["inventory", "pin"] as const)(
  "the %s must still match immediately before each challenge",
  (source) =>
    Effect.runPromise(
      Effect.gen(function* () {
        for (const index of [0, 3]) {
          using db = fresh();
          const { run, inventory, pin, prove } = yield* setup(db);
          // Preflight reads the registry once and the installation pin
          // twice. Change only the selected pre-challenge read.
          const preflight = source === "inventory" ? 1 : 2;
          let reads = 0;
          let attempts = 0;
          const changed = () => ++reads === preflight + index + 1;
          const different = {
            ...inventory,
            builder: { ...inventory.builder, credential: "d".repeat(32) },
          };
          yield* refused(
            run(
              {
                current: () =>
                  source === "inventory" && changed() ? different : inventory,
                challenge: (role, id) => {
                  attempts++;
                  return prove(role, id);
                },
              },
              {
                current: () =>
                  source === "pin" && changed()
                    ? { ...pin, epoch: pin.epoch + 1 }
                    : pin,
              },
            ),
          );
          expect(reads).toBeGreaterThan(preflight + index);
          expect(attempts).toBeLessThan(4);
        }
      }).pipe(Effect.scoped),
    ),
);

test("the signature verifier samples the ordered wall clock before fetching the issuer keys", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, now, run, calls, fetchKeys } = yield* setup(db);
      let sampled = false;
      let fetched = false;
      const source = sampledClock(clock, () => {
        if (calls.length && !fetched) {
          sampled = true;
          return now * 1000 + 1;
        }
        return now * 1000;
      });
      yield* refused(
        run(
          {
            fetchKeys: (url, options) => {
              fetched = sampled;
              return fetchKeys(url, options);
            },
          },
          {},
          source,
        ),
      );
      expect(fetched).toBe(true);
      expect((yield* run()).roles).toEqual(roles);
    }).pipe(Effect.scoped),
  ));

test("an active backing credential must last through the 30-second assertion", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, inventory, now, challenge, prove } = yield* setup(db);
      const check = (remaining: number) => {
        const builder = {
          ...inventory.builder,
          expiresAt: now * 1000 + remaining,
        };
        const signBuilder = challenge((role) => role, { access: builder });
        return run({
          current: () => ({ ...inventory, builder }),
          challenge: (role, id) =>
            role === "builder" ? signBuilder(role, id) : prove(role, id),
        });
      };
      expect((yield* check(30_000)).roles).toEqual(roles);
      yield* refused(check(29_999));
    }).pipe(Effect.scoped),
  ));

test("a monotonic reversal or a full 30 seconds stops delivery even with fixed wall time", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, now, calls, run } = yield* setup(db);
      let reads = 0;
      const wall = () => now * 1000;
      const reversal = sampledClock(clock, wall, () =>
        ++reads === 1 ? 1n : 0n,
      );
      yield* refused(run({}, {}, reversal));
      expect(reads).toBeGreaterThan(1);
      expect(calls).toHaveLength(0);
      const wait = (duration: bigint) => {
        const before = calls.length;
        const delayed = sampledClock(clock, wall, () =>
          calls.length === before + 4 ? duration : 0n,
        );
        return run({}, {}, delayed);
      };
      expect((yield* wait(29_999_999_999n)).roles).toEqual(roles);
      yield* refused(wait(30_000_000_000n));
      expect(calls).toHaveLength(8);
      // Spend 2 ms taking the entry wall sample, then another 29.999 s.
      let entered = false;
      const slowEntry = sampledClock(
        clock,
        () => {
          entered = true;
          return wall();
        },
        () =>
          calls.length === 12 ? 30_001_000_000n : entered ? 2_000_000n : 0n,
      );
      yield* refused(run({}, {}, slowEntry));
      expect(calls).toHaveLength(12);
    }).pipe(Effect.scoped),
  ));

test("the last monotonic read can cross a short assertion deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, now, run, calls, inventory, challenge, prove } =
        yield* setup(db);
      const short = challenge((role) => role, { exp: now + 1 });
      let final = false;
      let boundary = false;
      const source = sampledClock(
        clock,
        () => now * 1000 + (boundary ? 1000 : final ? 999 : 0),
        () => {
          if (final) boundary = true;
          return boundary ? 1_000_000_000n : 0n;
        },
      );
      yield* refused(
        run(
          {
            current: () => {
              final = calls.length === 4;
              return inventory;
            },
            challenge: (role, id) =>
              role === "builder" ? short(role, id) : prove(role, id),
          },
          {},
          source,
        ),
      );
      expect(boundary).toBe(true);
      expect(calls).toHaveLength(4);
    }).pipe(Effect.scoped),
  ));

test("the delivery wall sample must finish inside the monotonic window", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { clock, now, run, calls, inventory } = yield* setup(db);
      let final = false;
      let boundary = false;
      const source = sampledClock(
        clock,
        () => {
          if (final) boundary = true;
          return now * 1000 + (boundary ? 29_999 : 0);
        },
        () => (boundary ? 30_000_000_000n : final ? 29_999_000_000n : 0n),
      );
      yield* refused(
        run(
          {
            current: () => {
              final = calls.length === 4;
              return inventory;
            },
          },
          {},
          source,
        ),
      );
      expect(boundary).toBe(true);
      expect(calls).toHaveLength(4);
    }).pipe(Effect.scoped),
  ));

test.each(["revoked", "epoch", "stable", "drift", "gap"] as const)(
  "the complete epoch must cover checkedAt before the delivery sample (%s)",
  (change) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { clock, now, run, calls, inventory, pin, probe, challenge } =
          yield* setup(db);
        let final = false;
        let samples = 0;
        const changed = change === "revoked" || change === "epoch";
        // Deliver 1 ms before expiry. Isolate a 1 ms hidden loss of wall
        // time and a 1 ns sampling gap that rounds up to 1 ms.
        const wall = () => now * 1000 + (samples >= 2 ? 999 : 0);
        const elapsed = () => {
          if (!samples) return 0n;
          if (change === "drift") return 1_000_000_000n;
          return change === "gap" && samples === 2
            ? 999_000_001n
            : 999_000_000n;
        };
        const source = {
          ...sampledClock(clock, wall, elapsed),
          currentTimeMillisUnsafe: () => {
            if (final) samples++;
            return wall();
          },
        };
        const attempt = run(
          {
            challenge: challenge((role) => role, { exp: now + 1 }),
            current: () =>
              change === "revoked" && samples > 0
                ? {
                    ...inventory,
                    observer: { ...inventory.observer, state: "revoked" },
                  }
                : inventory,
          },
          {
            current: () =>
              changed && samples > 0 ? { ...pin, epoch: pin.epoch + 1 } : pin,
            probe: (target, id) =>
              probe(target, id).pipe(
                Effect.tap(() =>
                  Effect.sync(() => {
                    final = calls.length === 4;
                  }),
                ),
              ),
          },
          source,
        );
        if (change === "stable")
          expect(Number((yield* attempt).checkedAt)).toBe(now * 1000);
        else yield* refused(attempt);
        expect(samples).toBe(changed ? 1 : 2);
      }).pipe(Effect.scoped),
    ),
);
