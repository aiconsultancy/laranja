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
import { generateKeyPair, SignJWT, decodeJwt, type JWTPayload } from "jose";

import {
  claimFirstOwner,
  firstOwnerKey,
  firstOwnerStatus,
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
  const layer = (
    storage: Store = store,
    expected = reservation,
    read = () => Effect.succeed<unknown>(complete),
  ) =>
    Layer.merge(
      Layer.succeed(InstallationReader, InstallationReader.of({ pin, read })),
      Layer.succeed(
        OwnerControl,
        OwnerControl.of({
          store: storage,
          verify: authorize,
          reservation: expected,
        }),
      ),
    );
  return { store, values, pending, reservation, now, login, layer, complete };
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
      const stale = yield* Effect.promise(() => store.head(firstOwnerKey));
      if (!stale) return yield* Effect.die("expected a pending record");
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
      const lateRevocation = yield* Effect.promise(() =>
        store.put(firstOwnerKey, "revoked", {
          onlyIf: { etagMatches: stale.etag },
        }),
      );
      expect(lateRevocation).toBeNull();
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
      const { values, store, login, layer } = yield* bootstrap();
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
      for (const evidence of [
        empty,
        { ...complete, journal: { ...complete.journal, phase: "reserved" } },
        { ...complete, resources: { ...complete.resources, gateway: null } },
        {
          ...complete,
          access: { ...complete.access, ownerPrincipal: "user:replacement" },
        },
        withApplication(undefined),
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
        expect(["unavailable", "conflict"]).toContain(refused.reason);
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

test("a conditional revocation winning the race leaves a revoked invitation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, login, layer, reservation, complete } = yield* bootstrap();
      const pending = yield* Effect.promise(() => store.head(firstOwnerKey));
      if (!pending) return yield* Effect.die("expected a pending record");
      const revoked = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({ reservation, state: "revoked" });
      const revoke = () =>
        Effect.promise(async () => {
          await store.put(firstOwnerKey, revoked, {
            onlyIf: { etagMatches: pending.etag },
          });
          return complete;
        });
      for (const setup of [layer(store, reservation, revoke), layer()]) {
        const refused = yield* Effect.flip(
          claimFirstOwner(request(yield* login())).pipe(Effect.provide(setup)),
        );
        expect(refused.reason).toBe("conflict");
        expect(yield* firstOwnerStatus.pipe(Effect.provide(layer()))).toBe(
          "revoked",
        );
      }
    }),
  ));

test("check the invitation, assertion and sign-in again at the exact dispatch boundary", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const at = (verification: number, dispatch = verification) =>
        Effect.provideService(Clock.Clock, {
          currentTimeMillis: Effect.succeed(verification * 1000),
          currentTimeMillisUnsafe: () => dispatch * 1000,
          currentTimeNanos: clock.currentTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) => clock.sleep(duration),
        });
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
            at(expected.openedAt - 1),
          ),
        );
        expect(early.reason).toBe("denied");
        const jwt = yield* login({ exp: now + assertion });
        const attempt = yield* Effect.result(
          claimFirstOwner(request(jwt)).pipe(
            Effect.provide(setup),
            at(now, now + delay),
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
