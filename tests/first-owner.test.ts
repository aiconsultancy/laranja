import { expect, test } from "bun:test";

import {
  type Brand,
  Clock,
  Deferred,
  Effect,
  Layer,
  Ref,
  Schema,
} from "effect";
import { TestClock } from "effect/testing";
import { generateKeyPair, SignJWT, decodeJwt, type JWTPayload } from "jose";

import {
  claimFirstOwner,
  firstOwnerKey,
  firstOwnerStatus,
  InvitationOperator,
  InvitationTime,
  operatorInvitationRecord,
  revokeFirstOwnerInvitation,
  OwnerControl,
  OwnerRecord,
  OwnerReservation,
} from "../src/hosts/first-owner.ts";
import {
  inspectInstallation,
  installedOwner,
  InstallationReader,
} from "../src/hosts/installation.ts";
import type { Store } from "../src/hosts/store.ts";
import {
  target,
  empty,
  inventory,
  reader,
  pin,
} from "./installation-fixture.ts";
import { audience, authorize, fixture, sign } from "./site-fixture.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Reservation = typeof OwnerReservation.Type;
type Bound = Extract<typeof OwnerRecord.Type, { state: "claimed" }>;
export type OwnerContract = [
  Has<"InstallationPlan", Reservation["plan"]>,
  Has<"PrincipalId", Reservation["ownerPrincipal"]>,
  Has<"OwnerIdentityProviderId", Reservation["provider"]>,
  Has<"OwnerInvitationStart", Reservation["openedAt"]>,
  Has<"OwnerInvitationExpiry", Reservation["expiresAt"]>,
  Has<"OwnerAuthenticationTime", Bound["authenticatedAt"]>,
  Has<"OwnerBindingTime", Bound["boundAt"]>,
];

const immediate = (store: Store): typeof OwnerControl.Service.store => ({
  get: (key) => store.get(key),
  submitNow: (key, value, etag) => ({
    completion: store
      .put(key, value, { onlyIf: { etagMatches: etag } })
      .then((result) => {
        if (
          result === null ||
          (result instanceof Response && result.status === 412)
        )
          return "conflict";
        if (
          result &&
          typeof result === "object" &&
          Object.getPrototypeOf(result) === Object.prototype &&
          Object.keys(result).length === 0
        )
          return "applied";
        throw new Error("unknown outcome");
      }),
  }),
});
const bootstrap = Effect.fnUntraced(function* () {
  const { env, values } = fixture();
  const store = env.STORE;
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const first = yield* inspectInstallation(target).pipe(
    Effect.provide(reader(empty)),
  );
  if (first.state !== "new")
    return yield* Effect.die("expected a fresh installation");
  const { plan } = first;
  const complete = {
    ...empty,
    journal: { plan, phase: "complete" },
    resources: inventory(plan),
  } as const;
  const installed = yield* installedOwner(target).pipe(
    Effect.provide(reader(complete)),
  );
  const reservation: typeof OwnerReservation.Encoded = {
    ...installed,
    openedAt: now - 60,
    expiresAt: now + 600,
  };
  const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
  const pending = yield* encode({ reservation, state: "pending" });
  values.set(firstOwnerKey, pending);
  const login = (extra: JWTPayload = {}, subject = "owner") =>
    Effect.promise(() =>
      sign(subject, {
        email_verified: true,
        identity_provider_id: reservation.provider,
        auth_time: now - 1,
        iat: now,
        ...extra,
      }),
    );
  // A new service on each restart, backed by the same synthetic durable state.
  const journal = new Map([[firstOwnerKey, now - 3600]]);
  let locked = false;
  const time = () =>
    Layer.succeed(
      InvitationTime,
      InvitationTime.of({
        exclusive(run) {
          if (locked) throw new Error("installation busy");
          locked = true;
          try {
            return run((observed) => {
              const prior = journal.get(firstOwnerKey);
              if (prior === undefined || prior >= observed) return prior;
              journal.set(firstOwnerKey, observed);
              return journal.get(firstOwnerKey);
            });
          } finally {
            locked = false;
          }
        },
      }),
    );
  const layer = (
    storage: Store = store,
    expected = reservation,
    read = () => Effect.succeed<unknown>(complete),
  ) =>
    Layer.mergeAll(
      time(),
      Layer.succeed(InstallationReader, InstallationReader.of({ pin, read })),
      Layer.succeed(
        OwnerControl,
        OwnerControl.of({
          store: immediate(storage),
          verify: authorize,
          reservation: expected,
        }),
      ),
    );
  const operator = (
    storage: Store = store,
    expected = reservation,
    read = () => Effect.succeed<unknown>(complete),
  ) =>
    Layer.mergeAll(
      time(),
      Layer.succeed(InstallationReader, InstallationReader.of({ pin, read })),
      Layer.succeed(
        InvitationOperator,
        InvitationOperator.of({
          store: immediate(storage),
          reservation: expected,
        }),
      ),
    );
  return {
    store,
    values,
    journal,
    locked: () => locked,
    pending,
    reservation,
    now,
    login,
    layer,
    operator,
    complete,
  };
});
const request = (jwt: string, host = target.host) =>
  new Request("https://" + host + "/_claim", {
    method: "POST",
    headers: {
      Origin: "https://" + host,
      "Cf-Access-Jwt-Assertion": jwt,
      "Cf-Access-Authenticated-User-Email": target.owner,
    },
  });

test("two verified sign-ins read pending together and only one binds the owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, values, login, layer, reservation, complete } =
        yield* bootstrap();
      const arrived = yield* Ref.make(0);
      const gate = yield* Deferred.make<void>();
      const barrier = () =>
        Effect.gen(function* () {
          if ((yield* Ref.updateAndGet(arrived, (n) => n + 1)) === 2)
            yield* Deferred.succeed(gate, undefined);
          yield* Deferred.await(gate);
          return complete;
        });
      const first = yield* login({ jti: "one" });
      const second = yield* login({ jti: "two" });
      const race = yield* Effect.forEach(
        [first, second],
        (token) => Effect.result(claimFirstOwner(request(token))),
        { concurrency: 2 },
      ).pipe(
        Effect.provide(layer(store, reservation, barrier)),
        Effect.timeout("3 seconds"),
      );
      expect(race.map((r) => r._tag).sort()).toEqual(["Failure", "Success"]);
      for (const result of race) {
        if (result._tag === "Failure")
          expect(result.failure.reason).toBe("conflict");
        else expect(result.success).toBe("claimed");
      }
      expect(yield* Ref.get(arrived)).toBe(2);
      const bytes = values.get(firstOwnerKey);
      const saved = yield* Schema.decodeUnknownEffect(
        Schema.fromJsonString(OwnerRecord),
      )(bytes);
      expect(saved.state).toBe("claimed");
      if (saved.state !== "claimed") return;
      const roundTrip = yield* Schema.encodeEffect(OwnerRecord)(saved);
      expect(yield* Schema.decodeEffect(OwnerRecord)(roundTrip)).toEqual(saved);
      expect(
        Schema.is(OwnerRecord)({ ...saved, boundAt: reservation.openedAt }),
      ).toBe(false);
      expect(
        Schema.is(OwnerRecord)({
          ...saved,
          authenticatedAt: saved.boundAt + 1,
        }),
      ).toBe(false);
      expect(
        yield* Schema.encodeEffect(OwnerReservation)(saved.reservation),
      ).toEqual(reservation);
      expect(bytes).not.toContain(first);
      expect(bytes).not.toContain(second);
      expect(yield* firstOwnerStatus.pipe(Effect.provide(layer()))).toBe(
        "claimed",
      );
      for (const token of [first, second, yield* login({ jti: "fresh" })]) {
        const replay = yield* Effect.flip(
          claimFirstOwner(request(token)).pipe(Effect.provide(layer())),
        );
        expect(replay.reason).toBe("conflict");
      }
      const unauthenticated = yield* Effect.flip(
        claimFirstOwner(request("invalid")).pipe(Effect.provide(layer())),
      );
      expect(unauthenticated.reason).toBe("denied");
      expect(values.size).toBe(1);
      expect(values.get(firstOwnerKey)).toBe(bytes);
    }),
  ));

test("only the reserved person can claim with a fresh verified human sign-in", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, login, layer, pending, now, reservation } =
        yield* bootstrap();
      const valid = yield* login();
      const forged = yield* Effect.promise(async () => {
        const { privateKey } = await generateKeyPair("RS256");
        return new SignJWT(decodeJwt(valid))
          .setProtectedHeader({ alg: "RS256", kid: "test" })
          .sign(privateKey);
      });
      const crossSite = request(valid);
      crossSite.headers.set("Origin", "https://other.example.org");
      for (const req of [
        request(""),
        request("invalid"),
        request(forged),
        crossSite,
        new Request(request(valid), { method: "GET" }),
        new Request("https://" + target.host + "/", request(valid)),
        request(valid + "," + valid),
        request(valid, "other.example.org"),
        request(yield* login({}, "other")),
        request(yield* login({}, "")),
        request(yield* login({ common_name: "service" })),
        request(yield* login({ common_name: "" })),
        request(yield* login({ service_token_status: false })),
        request(yield* login({ service_token_status: "valid" })),
        request(yield* login({ email: "other@example.org" })),
        request(yield* login({ email_verified: false })),
        request(yield* login({ email_verified: undefined })),
        request(yield* login({ identity_provider_id: undefined })),
        request(yield* login({ identity_provider_id: "other" })),
        request(yield* login({ iss: "https://other.cloudflareaccess.com" })),
        request(yield* login({ aud: "another" })),
        request(yield* login({ aud: [audience, "another"] })),
        request(yield* login({ auth_time: undefined })),
        request(yield* login({ auth_time: reservation.openedAt })),
        request(yield* login({ auth_time: now + 60 })),
        request(yield* login({ iat: now - 10 })),
        request(yield* login({ exp: now - 1 })),
      ]) {
        const error = yield* Effect.flip(
          claimFirstOwner(req).pipe(Effect.provide(layer())),
        );
        expect(error.reason).toBe("denied");
        expect(values.get(firstOwnerKey)).toBe(pending);
      }
      expect(yield* firstOwnerStatus.pipe(Effect.provide(layer()))).toBe(
        "pending",
      );
    }),
  ));

test("a refreshed assertion cannot freshen an old sign-in or reopen a lapsed invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, login, layer, reservation, store, now } =
        yield* bootstrap();
      const earlier = { ...reservation, openedAt: now - 1000 };
      for (const [invite, authenticated] of [
        [earlier, now - 300],
        [{ ...earlier, expiresAt: now }, now - 1],
      ] as const) {
        const bytes = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({ reservation: invite, state: "pending" });
        values.set(firstOwnerKey, bytes);
        const expired = yield* Effect.flip(
          claimFirstOwner(
            request(yield* login({ auth_time: authenticated })),
          ).pipe(Effect.provide(layer(store, invite))),
        );
        expect(expired.reason).toBe("denied");
        expect(values.get(firstOwnerKey)).toBe(bytes);
        if (invite.expiresAt === now) {
          const status = yield* Effect.flip(
            firstOwnerStatus.pipe(Effect.provide(layer(store, invite))),
          );
          expect(status.reason).toBe("denied");
        }
      }
    }),
  ));

test("a missing, malformed or mismatched reservation never seeds an owner", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, store, reservation, login, layer, pending } =
        yield* bootstrap();
      const jwt = yield* login();
      for (const invalid of [
        { provider: "" },
        { ownerPrincipal: "service:bot.access" },
        { openedAt: reservation.expiresAt },
        { expiresAt: reservation.expiresAt * 1000 },
      ])
        expect(
          Schema.is(OwnerReservation)({ ...reservation, ...invalid }),
        ).toBe(false);
      for (const changed of [
        { plan: "c".repeat(64) },
        { target: { ...target, account: "c".repeat(32) } },
        { ownerPrincipal: "user:other" },
        { provider: "other" },
      ]) {
        const stale = yield* Effect.flip(
          firstOwnerStatus.pipe(
            Effect.provide(layer(store, { ...reservation, ...changed })),
          ),
        );
        expect(stale.reason).toBe("conflict");
      }
      for (const value of ["retired", pending + "!", "x".repeat(4097), null]) {
        if (value) values.set(firstOwnerKey, value);
        else values.clear();
        const bad = yield* Effect.flip(
          claimFirstOwner(request(jwt)).pipe(Effect.provide(layer())),
        );
        expect(bad.reason).toBe("unavailable");
        expect(values.get(firstOwnerKey) ?? null).toBe(value);
      }
    }),
  ));

test("after a lost write response a restarted reader finds the binding and replay is refused", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, store, login, layer, operator } = yield* bootstrap();
      const interrupted: Store = {
        ...store,
        async put(key, value, options) {
          await store.put(key, value, options);
          throw new Error("lost reply");
        },
      };
      const token = yield* login();
      const attempt = yield* Effect.flip(
        claimFirstOwner(request(token)).pipe(
          Effect.provide(layer(interrupted)),
        ),
      );
      expect(attempt.reason).toBe("unavailable");
      const after = values.get(firstOwnerKey);
      expect(
        yield* operatorInvitationRecord.pipe(Effect.provide(operator())),
      ).toBe("claimed");
      expect(yield* firstOwnerStatus.pipe(Effect.provide(layer()))).toBe(
        "claimed",
      );
      const replay = yield* Effect.flip(
        claimFirstOwner(request(token)).pipe(Effect.provide(layer())),
      );
      expect(replay.reason).toBe("conflict");
      expect(values.get(firstOwnerKey)).toBe(after);
    }),
  ));

test("a write acknowledgement needs matching readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, login, layer, values, pending } = yield* bootstrap();
      const dropped: Store = { ...store, put: () => Promise.resolve({}) };
      const err = yield* Effect.flip(
        claimFirstOwner(request(yield* login())).pipe(
          Effect.provide(layer(dropped)),
        ),
      );
      expect(err.reason).toBe("unavailable");
      expect(values.get(firstOwnerKey)).toBe(pending);
      expect(
        yield* claimFirstOwner(request(yield* login())).pipe(
          Effect.provide(layer()),
        ),
      ).toBe("claimed");
    }),
  ));

test("agreeing reservations cannot replace independent installed application evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, store, reservation, login, layer, complete, pending } =
        yield* bootstrap();
      const { ingress } = complete.resources;
      const jwt = yield* login();
      const withApplication = (application: unknown) => ({
        ...complete,
        resources: {
          ...complete.resources,
          ingress: { ...ingress, application },
        },
      });
      const malformed = withApplication(undefined);
      for (const evidence of [
        empty,
        { ...complete, journal: { ...complete.journal, phase: "reserved" } },
        { ...complete, resources: { ...complete.resources, gateway: null } },
        {
          ...complete,
          access: { ...complete.access, ownerPrincipal: "user:replacement" },
        },
        malformed,
        {
          ...complete,
          resources: {
            ...complete.resources,
            ingress: {
              plan: ingress.plan,
              state: "complete",
              policyDigest: ingress.policyDigest,
            },
          },
        },
        withApplication({ ...ingress.application, host: "other.example.org" }),
        withApplication({ ...ingress.application, audience: "b".repeat(64) }),
        withApplication({
          ...ingress.application,
          issuer: "https://other.cloudflareaccess.com",
        }),
        withApplication({ ...ingress.application, provider: "unrelated" }),
      ]) {
        const refused = yield* Effect.flip(
          claimFirstOwner(request(jwt)).pipe(
            Effect.provide(
              layer(store, reservation, () => Effect.succeed(evidence)),
            ),
          ),
        );
        expect(refused.reason).toBe(
          evidence === malformed ? "unavailable" : "conflict",
        );
        expect(values.get(firstOwnerKey)).toBe(pending);
      }
      const unrelated = { ...reservation, plan: "e".repeat(64) };
      const bytes = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({ reservation: unrelated, state: "pending" });
      values.set(firstOwnerKey, bytes);
      const refused = yield* Effect.flip(
        claimFirstOwner(request(jwt)).pipe(
          Effect.provide(layer(store, unrelated)),
        ),
      );
      expect(refused.reason).toBe("conflict");
      expect(values.get(firstOwnerKey)).toBe(bytes);
    }),
  ));

test("only the first conditional transition wins when both read pending", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const winner of ["claimed", "revoked"] as const) {
        const { store, values, login, layer, operator, reservation, complete } =
          yield* bootstrap();
        const claim = claimFirstOwner(request(yield* login()));
        const revoke = revokeFirstOwnerInvitation;
        // The loser is inspecting the installation after reading pending.
        // Let the competitor commit before the loser can dispatch its write.
        const inspectDuringRace = () =>
          Effect.gen(function* () {
            const outcome =
              winner === "claimed"
                ? yield* claim.pipe(Effect.provide(layer()))
                : yield* revoke.pipe(Effect.provide(operator()));
            expect(outcome).toBe(winner);
            return complete;
          }).pipe(Effect.orDie);
        const loser =
          winner === "claimed"
            ? revoke.pipe(
                Effect.provide(operator(store, reservation, inspectDuringRace)),
              )
            : claim.pipe(
                Effect.provide(layer(store, reservation, inspectDuringRace)),
              );
        expect((yield* Effect.flip(loser)).reason).toBe("conflict");
        expect(yield* firstOwnerStatus.pipe(Effect.provide(layer()))).toBe(
          winner,
        );
        const bytes = values.get(firstOwnerKey);
        const readOnly: Store = {
          ...store,
          put: () => Promise.reject(new Error("unexpected rewrite")),
        };
        expect(
          (yield* Effect.flip(revoke.pipe(Effect.provide(operator(readOnly)))))
            .reason,
        ).toBe("conflict");
        expect(
          (yield* Effect.flip(claim.pipe(Effect.provide(layer(readOnly)))))
            .reason,
        ).toBe("conflict");
        expect(values.get(firstOwnerKey)).toBe(bytes);
      }
    }),
  ));

test("operator revocation requires the matching open invitation and installed target", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, values, reservation, operator, pending } =
        yield* TestClock.withLive(bootstrap());
      const revoke = revokeFirstOwnerInvitation;
      yield* TestClock.setTime((reservation.openedAt - 1) * 1000);
      expect(
        (yield* Effect.flip(revoke.pipe(Effect.provide(operator())))).reason,
      ).toBe("denied");
      yield* TestClock.setTime((reservation.openedAt + 1) * 1000);
      for (const setup of [
        operator(store, { ...reservation, ownerPrincipal: "user:another" }),
        operator(store, {
          ...reservation,
          expiresAt: reservation.expiresAt + 10,
        }),
        operator(store, reservation, () => Effect.succeed(empty)),
      ]) {
        expect(
          (yield* Effect.flip(revoke.pipe(Effect.provide(setup)))).reason,
        ).toBe("conflict");
      }
      yield* TestClock.setTime(reservation.expiresAt * 1000);
      expect(
        (yield* Effect.flip(revoke.pipe(Effect.provide(operator())))).reason,
      ).toBe("denied");
      expect(values.get(firstOwnerKey)).toBe(pending);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a failed revocation readback leaves the operator to confirm state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, operator, reservation } = yield* bootstrap();
      let reads = 0;
      const interrupted: Store = {
        ...store,
        get: (key) =>
          ++reads === 2
            ? Promise.reject(new Error("lost readback"))
            : store.get(key),
      };
      const failure = yield* Effect.flip(
        revokeFirstOwnerInvitation.pipe(Effect.provide(operator(interrupted))),
      );
      expect(failure.reason).toBe("unavailable");
      const check = (expected = reservation) =>
        operatorInvitationRecord.pipe(
          Effect.provideService(InvitationOperator, {
            store: immediate(store),
            reservation: expected,
          }),
        );
      expect(yield* check()).toBe("revoked");
      expect(
        (yield* Effect.flip(check({ ...reservation, provider: "unrelated" })))
          .reason,
      ).toBe("conflict");
      expect(
        (yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(Effect.provide(operator())),
        )).reason,
      ).toBe("conflict");
    }),
  ));

test("a clock rewind during inspection is denied and the signed start is inclusive", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        now,
        login,
        reservation,
        values,
        pending,
        layer,
        store,
        complete,
      } = yield* TestClock.withLive(bootstrap());
      const jwt = yield* login({
        auth_time: now - 30,
        iat: now - 20,
        nbf: now - 1,
      });
      for (const [initial, offset] of [
        [-2, -2],
        [-1, -2],
        [-1, -1],
      ] as const) {
        yield* TestClock.setTime((now + initial) * 1000);
        const rewind = () =>
          TestClock.setTime((now + offset) * 1000).pipe(Effect.as(complete));
        const result = yield* Effect.result(
          claimFirstOwner(request(jwt)).pipe(
            Effect.provide(layer(store, reservation, rewind)),
          ),
        );
        if (offset === -2) {
          expect(result._tag).toBe("Failure");
          if (result._tag === "Failure")
            expect(result.failure.reason).toBe("denied");
          expect(values.get(firstOwnerKey)).toBe(pending);
        } else expect(result._tag).toBe("Success");
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

const at = (
  clock: Clock.Clock,
  verification: number,
  dispatch: number | (() => number) = verification,
) => {
  let sampled = 0;
  return Effect.provideService(Clock.Clock, {
    currentTimeMillis: Effect.succeed(verification * 1000),
    currentTimeMillisUnsafe: () =>
      sampled++ < 2
        ? verification * 1000
        : (typeof dispatch === "number" ? dispatch : dispatch()) * 1000,
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => clock.sleep(duration),
  });
};

test("check the invitation, assertion and sign-in again at the exact dispatch boundary", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      for (const [delay, assertion, invitation, accepted] of [
        [298, 600, 600, true],
        [299, 600, 600, false],
        [120, 120, 600, false],
        [120, 600, 120, false],
        [-1, 600, 600, false],
      ] as const) {
        const { now, store, values, login, layer, reservation } =
          yield* bootstrap();
        const expected = { ...reservation, expiresAt: now + invitation };
        const pending = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({ reservation: expected, state: "pending" });
        values.set(firstOwnerKey, pending);
        const setup = layer(store, expected);
        const early = yield* Effect.flip(
          firstOwnerStatus.pipe(
            Effect.provide(setup),
            at(clock, expected.openedAt - 1),
          ),
        );
        expect(early.reason).toBe("denied");
        const jwt = yield* login({ exp: now + assertion });
        const attempt = yield* Effect.result(
          claimFirstOwner(request(jwt)).pipe(
            Effect.provide(setup),
            at(clock, now, now + delay),
          ),
        );
        expect(attempt._tag).toBe(accepted ? "Success" : "Failure");
        if (attempt._tag === "Failure") {
          expect(attempt.failure.reason).toBe("denied");
          expect(values.get(firstOwnerKey)).toBe(pending);
        }
      }
    }),
  ));

test("expiry survives a clock rewind and a service restart with the same invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      for (const path of [
        "claim",
        "dispatch",
        "status",
        "revoke",
        "revokeDispatch",
        "slowClaim",
        "slowRevoke",
        "inventory",
      ] as const) {
        const {
          now,
          login,
          values,
          store,
          layer,
          operator,
          reservation,
          journal,
        } = yield* bootstrap();
        const expected = { ...reservation, expiresAt: now + 60 };
        const pending = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({ reservation: expected, state: "pending" });
        values.set(firstOwnerKey, pending);
        const jwt = yield* login({ nbf: now - 1, exp: now + 3600 });
        let writes = 0;
        const counted: Store = {
          ...store,
          put: (...args) => {
            writes++;
            return store.put(...args);
          },
        };
        const setup = layer(counted, expected);
        const claim = claimFirstOwner(request(jwt)).pipe(Effect.provide(setup));
        const revoke = revokeFirstOwnerInvitation.pipe(
          Effect.provide(operator(counted, expected)),
        );
        const observed = {
          claim,
          slowClaim: claim,
          slowRevoke: revoke,
          revokeDispatch: revoke,
          inventory: firstOwnerStatus.pipe(
            Effect.provide(
              layer(counted, expected, () => Effect.succeed<unknown>(null)),
            ),
          ),
          dispatch: claim,
          status: firstOwnerStatus.pipe(Effect.provide(setup)),
          revoke,
        }[path];
        const slow = path === "slowClaim" || path === "slowRevoke";
        const decision =
          path === "dispatch" || path === "revokeDispatch" || slow
            ? now
            : expected.expiresAt;
        let samples = 0;
        const refusal = yield* Effect.flip(
          observed.pipe(
            at(clock, decision, () =>
              slow && samples++ === 0
                ? expected.expiresAt - 1
                : expected.expiresAt,
            ),
          ),
        );
        expect(refusal.reason).toBe(
          path === "inventory" ? "unavailable" : "denied",
        );
        expect(journal.get(firstOwnerKey)).toBe(expected.expiresAt);
        const restarted = layer(counted, expected);
        const replay = yield* Effect.flip(
          claimFirstOwner(request(jwt)).pipe(
            Effect.provide(restarted),
            at(clock, now),
          ),
        );
        expect(replay.reason).toBe("denied");
        const retried = yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(
            Effect.provide(operator(counted, expected)),
            at(clock, now),
          ),
        );
        expect(retried.reason).toBe("denied");
        expect(journal.get(firstOwnerKey)).toBe(expected.expiresAt);
        expect(writes).toBe(0);
        expect(values.get(firstOwnerKey)).toBe(pending);
      }
    }),
  ));

test("only verified requests advance time and missing clock state fails closed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { login, values, layer, journal, pending, reservation } =
        yield* bootstrap();
      const clock = yield* Clock.Clock;
      const before = journal.get(firstOwnerKey);
      const invalid = yield* Effect.flip(
        claimFirstOwner(request("invalid")).pipe(
          Effect.provide(layer()),
          at(clock, reservation.expiresAt),
        ),
      );
      expect(invalid.reason).toBe("denied");
      expect(journal.get(firstOwnerKey)).toBe(before);
      journal.clear();
      const failure = yield* Effect.flip(
        claimFirstOwner(request(yield* login())).pipe(Effect.provide(layer())),
      );
      expect(failure.reason).toBe("unavailable");
      expect(journal.size).toBe(0);
      expect(values.get(firstOwnerKey)).toBe(pending);
    }),
  ));

test("revocation refuses expiry or rewind at dispatch without writing the invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      for (const delay of [600, -1]) {
        const { store, operator, now, pending, values } = yield* bootstrap();
        let writes = 0;
        const counted: Store = {
          ...store,
          put: (...args) => {
            writes++;
            return store.put(...args);
          },
        };
        const failure = yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(
            Effect.provide(operator(counted)),
            at(clock, now, now + delay),
          ),
        );
        expect(failure.reason).toBe("denied");
        expect(writes).toBe(0);
        expect(values.get(firstOwnerKey)).toBe(pending);
      }
    }),
  ));

test("dispatch holds the shared installation lock only until the store call returns", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const action of ["claim", "revoke"] as const) {
        const { login, store, layer, operator, locked } = yield* bootstrap();
        const tracked: Store = {
          ...store,
          put: (...args) => {
            expect(locked()).toBe(true);
            return store.put(...args).then((value) => {
              expect(locked()).toBe(false);
              return value;
            });
          },
        };
        if (action === "claim")
          yield* claimFirstOwner(request(yield* login())).pipe(
            Effect.provide(layer(tracked)),
          );
        else
          yield* revokeFirstOwnerInvitation.pipe(
            Effect.provide(operator(tracked)),
          );
      }
    }),
  ));

test("an interrupted submitted claim may settle after an operator reads pending", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, login, operator, layer } = yield* bootstrap();
      const submitted: Parameters<Store["put"]>[] = [];
      const provider: Store = {
        ...store,
        put: (...args) => {
          submitted.push(args);
          return Promise.reject(new Error("lost reply"));
        },
      };
      const err = yield* Effect.flip(
        claimFirstOwner(request(yield* login())).pipe(
          Effect.provide(layer(provider)),
        ),
      );
      expect(err.reason).toBe("unavailable");
      expect(submitted).toHaveLength(1);
      expect(
        yield* operatorInvitationRecord.pipe(Effect.provide(operator())),
      ).toBe("pending");
      for (const args of submitted)
        yield* Effect.promise(() => store.put(...args));
      expect(
        yield* operatorInvitationRecord.pipe(Effect.provide(operator())),
      ).toBe("claimed");
    }),
  ));

test("a second change within the window refuses dispatch and retains the greatest sample", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      for (const delta of [1, -1]) {
        const { now, store, operator, journal, locked } = yield* bootstrap();
        let samples = 0;
        let writes = 0;
        const failure = yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(
            Effect.provide(
              operator({
                ...store,
                put: () => {
                  writes++;
                  return Promise.resolve(null);
                },
              }),
            ),
            at(clock, now, () => {
              expect(locked()).toBe(true);
              return samples++ === 0 ? now + 10 : now + 10 + delta;
            }),
          ),
        );
        expect(failure.reason).toBe("denied");
        expect(writes).toBe(0);
        expect(journal.get(firstOwnerKey)).toBe(now + 10 + Math.max(0, delta));
      }
    }),
  ));

test("an identical competing revocation cannot turn a failed or uncertain acknowledgement into success", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [status, reason] of [
        [412, "conflict"],
        [500, "unavailable"],
      ] as const) {
        const { store, operator, reservation, complete } = yield* bootstrap();
        const competing = () =>
          revokeFirstOwnerInvitation.pipe(
            Effect.provide(operator()),
            Effect.orDie,
            Effect.as(complete),
          );
        const losing: Store = {
          ...store,
          put: () => Promise.resolve(new Response(null, { status })),
        };
        const result = yield* Effect.flip(
          revokeFirstOwnerInvitation.pipe(
            Effect.provide(operator(losing, reservation, competing)),
          ),
        );
        expect(result.reason).toBe(reason);
        expect(
          yield* operatorInvitationRecord.pipe(Effect.provide(operator())),
        ).toBe("revoked");
      }
    }),
  ));
