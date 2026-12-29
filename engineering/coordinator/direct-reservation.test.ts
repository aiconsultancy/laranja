import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  archiveDirectSite,
  directApplication,
  reviewDirectSite,
} from "../../src/hosts/direct-site.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import { initialState } from "../../src/release/index.ts";
import {
  authorize,
  fixture,
  owner,
  policy,
  sign,
} from "../../tests/site-fixture.ts";
import { coordinator } from "./client.ts";
import { directReservation, DirectRegistration } from "./direct-reservation.ts";
import { Scope } from "./environment.ts";
import { withRuntime } from "./runtime.ts";

const scope = Scope.make("studio/shop/production");
const changeScope = { organizationId: "studio", projectId: "shop" };
const destination = {
  ...changeScope,
  serviceId: "site",
  origin: "https://site.example.org",
  environment: "production",
} as const;
const request = (token = owner) =>
  new Request(destination.origin, {
    method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
const setup = Effect.fnUntraced(function* () {
  const { env, values } = fixture();
  const binding = {
    ...destination,
    revision: 1,
    policy: { ...policy, changeScope },
    testsRequired: false,
    lockedTestsRequired: false,
  };
  const snapshot = { ...destination, revision: 1, release: initialState };
  const site = {
    binding,
    store: env.STORE,
    state: () => Effect.succeed(snapshot),
    archiveStateNow: () => ({ ...snapshot, observationRevision: 1 }),
  };
  const directory = { current: () => [site], verify: authorize };
  const html = new TextEncoder().encode("<p>Welcome</p>");
  const css = new TextEncoder().encode("p{color:green}");
  const upload = {
    "index.html": new Blob([html]),
    "styles.css": new Blob([css]),
  };
  const input = {
    ...destination,
    generation: 0,
    artifactDigest: bundleDigest(html, css),
  };
  const view = yield* reviewDirectSite(directory, request(), input, upload);
  const archive = yield* archiveDirectSite(directory, request(), view, upload);
  const now = yield* Clock.currentTimeMillis;
  const reviewer = "user:check";
  const rules = {
    scope,
    policy: binding.policy,
    observer: "service:observer.access",
    revoked: [],
    delegations: [],
    expiries: [reviewer, view.principal].map((principal) => ({
      principal,
      expires: now + 60000,
    })),
  };
  const registration = {
    binding,
    rules,
    reviewer,
    policyVersion: "v1",
    archive,
    compatible: true,
  } satisfies typeof DirectRegistration.Encoded;
  const run = (
    current: () => unknown = () => registration,
    token = owner,
    operation: unknown = "ship",
  ) =>
    directReservation(
      { store: env.STORE, scope, current, verify: authorize },
      request(token),
      operation,
    );
  return { run, values, registration, input, now, store: env.STORE };
});

test(
  "reserve a signed folder on the environment journal without inventing a Git head or test result",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const { run, registration, input } = yield* setup();
          const client = coordinator(runtime, scope);
          yield* client.seed(initialState);
          const command = yield* run();
          expect(command.plan.release.toString()).toBe(input.artifactDigest);
          expect(registration.archive.view.tests).toBe("Not run");
          expect(command.action).toMatchObject({
            _tag: "Request",
            proof: {
              verifier: registration.reviewer,
              release: input.artifactDigest,
            },
          });
          const reserved = yield* client.decide(command);
          expect(reserved).toEqual({
            result: "reserved",
            generation: 0,
            operation: "ship",
          });
          yield* runtime.restart;
          expect(yield* client.decide(yield* run())).toEqual(reserved);
          expect(
            yield* client.decide(yield* run(undefined, owner, "another")),
          ).toEqual({ reason: "busy" });
          const changed = yield* run(() => ({
            ...registration,
            policyVersion: "v2",
          }));
          expect((yield* client.send(changed)).status).toBe(409);
          expect(
            yield* client.decide({
              ...command,
              action: { _tag: "Approve", fresh: true },
            }),
          ).toEqual({ reason: "self" });
          expect(yield* client.state).toMatchObject({
            _tag: "reserved",
            live: null,
            requester: command.actor,
            verifier: registration.reviewer,
          });
          expect(
            yield* client.decide({ ...command, action: { _tag: "Cancel" } }),
          ).toMatchObject({ result: "cancelled" });
          const replacement = yield* run(
            () => ({ ...registration, policyVersion: "v2" }),
            owner,
            "replacement",
          );
          expect(yield* client.decide(replacement)).toMatchObject({
            result: "reserved",
            operation: "replacement",
          });
        }),
      ),
    ),
  30000,
);

test("refuse substituted archives, changed scope and grants, locked gates and damaged bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { run, registration, values, now } = yield* setup();
      const { binding, archive, rules } = registration;
      const codec = Schema.fromJsonString(DirectRegistration);
      const original =
        yield* Schema.decodeEffect(DirectRegistration)(registration);
      const restored = yield* Schema.decodeEffect(codec)(
        yield* Schema.encodeEffect(codec)(original),
      );
      expect(yield* run(() => restored)).toEqual(yield* run());
      for (const user of ["reader", "check", "prod", ""]) {
        const token = yield* Effect.promise(() => sign(user));
        expect((yield* Effect.flip(run(undefined, token))).status).toBe(403);
      }
      for (const update of [
        { issuer: "https://other.cloudflareaccess.com" },
        { audience: "c".repeat(64) },
      ]) {
        const changed = yield* Schema.decodeEffect(DirectRegistration)({
          ...registration,
          binding: { ...binding, policy: { ...binding.policy, ...update } },
        });
        expect(directApplication(changed.binding.policy)).not.toBe(
          archive.view.application,
        );
      }
      expect(archive.view.application).toMatch(/^[a-f0-9]{64}$/);
      for (const patch of [
        ...[
          { issuer: "https://other.cloudflareaccess.com" },
          { audience: "c".repeat(64) },
        ].map((update) => {
          const policy = { ...binding.policy, ...update };
          return {
            binding: { ...binding, policy },
            rules: { ...rules, policy },
          };
        }),
        {
          archive: {
            ...archive,
            view: { ...archive.view, application: "b".repeat(64) },
          },
        },
        {
          rules: {
            ...rules,
            policy: {
              ...rules.policy,
              members: rules.policy.members.filter(
                (m) => m.principal !== "user:reader",
              ),
            },
          },
        },
        { reviewer: archive.view.principal },
        { compatible: false },
        { archive: { ...archive, archived: false } },
        { rules: { ...rules, scope: "studio/shop/preview" } },
        {
          rules: {
            ...rules,
            expiries: rules.expiries.map((row) => ({ ...row, expires: now })),
          },
        },
        ...[registration.reviewer, archive.view.principal].map((id) => ({
          rules: { ...rules, revoked: [id] },
        })),
        ...[
          { revision: 2 },
          { origin: "https://else.example.org" },
          { serviceId: "other" },
          { testsRequired: true },
          { lockedTestsRequired: true },
        ].map((update) => ({ binding: { ...binding, ...update } })),
      ]) {
        const bad = { ...registration, ...patch };
        let calls = 0;
        for (const read of [
          () => bad,
          () => (++calls === 1 ? registration : bad),
        ])
          expect((yield* Effect.flip(run(read))).status).toBe(403);
      }
      expect((yield* Effect.flip(run(undefined, owner, "bad/op"))).status).toBe(
        403,
      );
      for (const key of values.keys())
        values.set(key, '{"html":"YQ==","css":null}');
      expect((yield* Effect.flip(run())).status).toBe(403);
      values.clear();
      expect((yield* Effect.flip(run())).status).toBe(403);
    }),
  ));

test("bound the canonical envelope before loading it and recheck expiry after the archive read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, values, registration, now, run } = yield* setup();
      const clock = yield* TestClock.make();
      yield* clock.setTime(now);
      let reads = 0;
      const token = yield* Effect.promise(() =>
        sign("owner", {
          iat: Math.floor(now / 1000),
          exp: Math.floor(now / 1000) + 30,
        }),
      );
      const check = (huge: boolean) =>
        directReservation(
          {
            scope,
            verify: authorize,
            current: () => registration,
            store: {
              ...store,
              get: (key) =>
                store.get(key).then((item) => {
                  if (!item) return null;
                  return {
                    ...item,
                    size: huge ? 4 * 1024 * 1024 : item.size,
                    arrayBuffer() {
                      reads++;
                      return item.arrayBuffer();
                    },
                    text() {
                      reads++;
                      return item.text();
                    },
                  };
                }),
            },
          },
          request(token),
          "ship",
        ).pipe(
          Effect.provideService(Clock.Clock, {
            ...clock,
            currentTimeMillisUnsafe: () => now + (reads ? 31000 : 0),
          }),
        );
      expect((yield* Effect.flip(check(true))).status).toBe(403);
      expect(reads).toBe(0);
      expect((yield* Effect.flip(check(false))).status).toBe(403);
      expect(reads).toBe(1);
      for (const [key, body] of values) values.set(key, body + " ");
      expect((yield* Effect.flip(run())).status).toBe(403);
    }).pipe(Effect.scoped),
  ));

test("check both grants before archive I/O and withhold outages after revocation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { store, registration } = yield* setup();
      const { rules, reviewer, archive } = registration;
      for (const principal of [reviewer, archive.view.principal]) {
        const revoked = {
          ...registration,
          rules: { ...rules, revoked: [principal] },
        };
        for (const phase of ["before", "during", "never"]) {
          let reads = 0;
          const host = {
            scope,
            verify: authorize,
            current: () =>
              phase === "before" || (phase === "during" && reads > 0)
                ? revoked
                : registration,
            store: {
              ...store,
              get: () => {
                reads++;
                return Promise.reject(new Error("storage offline"));
              },
            },
          };
          const failure = yield* Effect.flip(
            directReservation(host, request(), "ship"),
          );
          expect(failure.status).toBe(phase === "never" ? 503 : 403);
          expect(reads).toBe(phase === "before" ? 0 : 1);
        }
      }
      let reads = 0;
      let bodies = 0;
      const host = {
        scope,
        verify: authorize,
        current: () => (reads > 0 ? undefined : registration),
        store: {
          ...store,
          get: (key: string) =>
            store.get(key).then((item) => {
              reads++;
              return (
                item && {
                  ...item,
                  arrayBuffer() {
                    bodies++;
                    return item.arrayBuffer();
                  },
                }
              );
            }),
        },
      };
      expect(
        (yield* Effect.flip(directReservation(host, request(), "ship"))).status,
      ).toBe(403);
      expect(reads).toBe(1);
      expect(bodies).toBe(0);
    }),
  ));

test("recheck the binding during each clock sample and on a failed body read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { registration, now, store } = yield* setup();
      const clock = yield* TestClock.make();
      yield* clock.setTime(now);
      for (const phase of ["before", "metadata", "body", "never"]) {
        let reads = 0;
        let bodies = 0;
        let changed = false;
        const host = {
          scope,
          verify: authorize,
          current: () => (changed ? undefined : registration),
          store: {
            ...store,
            get(key: string) {
              reads++;
              return store.get(key).then(
                (item) =>
                  item && {
                    ...item,
                    arrayBuffer() {
                      bodies++;
                      return Promise.reject(new Error("body offline"));
                    },
                  },
              );
            },
          },
        };
        const failure = yield* Effect.flip(
          directReservation(host, request(), "ship").pipe(
            Effect.provideService(Clock.Clock, {
              ...clock,
              currentTimeMillisUnsafe: () => {
                changed =
                  phase === "before" ||
                  (phase === "metadata" && reads > 0) ||
                  (phase === "body" && bodies > 0);
                return now;
              },
            }),
          ),
        );
        expect(failure.status).toBe(phase === "never" ? 503 : 403);
        expect(reads).toBe(phase === "before" ? 0 : 1);
        expect(bodies).toBe(phase === "before" || phase === "metadata" ? 0 : 1);
      }
    }).pipe(Effect.scoped),
  ));

test("stop at the exact read or result boundary when the directory lookup crosses expiry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { registration, now, store } = yield* setup();
      const clock = yield* TestClock.make();
      yield* clock.setTime(now);
      for (const [expiry, seconds] of [
        [60000, 120],
        [30000, 30],
        [-2000, 120],
      ] as const) {
        const issued = Math.floor(now / 1000);
        const token = yield* Effect.promise(() =>
          sign("owner", {
            iat: issued - 5,
            nbf: issued,
            exp: issued + seconds,
          }),
        );
        for (const boundary of [2, 3, 4]) {
          let calls = 0;
          let reads = 0;
          let bodies = 0;
          const host = {
            scope,
            verify: authorize,
            current: () => {
              calls++;
              return registration;
            },
            store: {
              ...store,
              get(key: string) {
                reads++;
                return store.get(key).then(
                  (item) =>
                    item && {
                      ...item,
                      arrayBuffer() {
                        bodies++;
                        return item.arrayBuffer();
                      },
                    },
                );
              },
            },
          };
          const failure = yield* Effect.flip(
            directReservation(host, request(token), "ship").pipe(
              Effect.provideService(Clock.Clock, {
                ...clock,
                currentTimeMillisUnsafe: () =>
                  now + (calls >= boundary ? expiry : 0),
              }),
            ),
          );
          expect(failure.status).toBe(403);
          expect(reads).toBe(boundary > 2 ? 1 : 0);
          expect(bodies).toBe(boundary > 3 ? 1 : 0);
        }
      }
    }).pipe(Effect.scoped),
  ));

test("deny a monotonic clock before the signed not-before time and reject the wrong request envelope", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { registration, now, store } = yield* setup();
      const clock = yield* TestClock.make();
      const issued = Math.floor(now / 1000);
      const token = yield* Effect.promise(() =>
        sign("owner", {
          iat: issued - 5,
          nbf: issued,
          exp: issued + 30,
        }),
      );
      let reads = 0;
      const host = {
        scope,
        verify: authorize,
        current: () => registration,
        store: {
          ...store,
          get(key: string) {
            reads++;
            return store.get(key);
          },
        },
      };
      const run = (input: Request, target = scope) =>
        directReservation({ ...host, scope: target }, input, "ship").pipe(
          Effect.provideService(Clock.Clock, clock),
        );
      yield* clock.setTime(issued * 1000 - 1);
      expect((yield* Effect.flip(run(request(token)))).status).toBe(403);
      yield* clock.setTime(issued * 1000);
      const headers = request(token).headers;
      for (const invalid of [
        run(new Request(destination.origin, { headers })),
        run(
          new Request("https://other.example.org", { method: "POST", headers }),
        ),
        run(request(token), Scope.make("studio/other/production")),
      ])
        expect((yield* Effect.flip(invalid)).status).toBe(403);
      expect(reads).toBe(0);
      yield* run(request(token));
      expect(reads).toBe(1);
    }).pipe(Effect.scoped),
  ));
