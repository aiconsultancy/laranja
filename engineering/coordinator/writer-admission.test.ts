import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { Generation, initialState } from "../../src/release/index.ts";
import {
  activateSite,
  drill,
  pause,
  restorePaused,
} from "./approval-site-fixture.ts";
import {
  authorityTime,
  authorize,
  current,
  releaseProofValid,
} from "./authority.ts";
import { Target } from "./delivery.ts";
import { manifestKey, pointerKey } from "./desired.ts";
import { identities } from "./identity-fixture.ts";
import { JournalEntry } from "./journal.ts";
import { Expiry } from "./permissions.ts";
import {
  activeCandidateKey,
  staticArtifactKey,
  verifiedEvidenceKey,
  verifyCandidate,
} from "./proof.ts";
import { withRuntime } from "./runtime.ts";
import { json, namespace, selected, success } from "./selected-fixture.ts";
import {
  access,
  human as operator,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";
import { seed } from "./worker.ts";

test.each(["legacy seed", "cancelled reservation"])(
  "a new Request rechecks the writer after proof verification across restart (%s)",
  (history) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            if (history === "legacy seed") {
              // Previous direct writers seeded before they verified the proof.
              const rows = new Map<string, unknown>();
              expect(
                seed(
                  { get: rows.get.bind(rows), put: rows.set.bind(rows) },
                  scope,
                  initialState,
                  true,
                ).status,
              ).toBe(201);
              const loaded = yield* host.request(
                scope,
                new Request("https://coordinator.test/fixture-snapshot", {
                  method: "PUT",
                  body: yield* json(Object.fromEntries(rows)),
                }),
              );
              expect(loaded.status).toBe(200);
            } else {
              const target = {
                ...client.target,
                operation: Target.fields.operation.make("earlier"),
              };
              for (const action of ["Request", "Cancel"])
                yield* success(
                  yield* client.post(operator, { action, target }),
                );
            }
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const before = yield* inspect;
            expect(before).toMatchObject({
              count: history === "legacy seed" ? 0 : 2,
            });
            yield* host.restart;
            yield* client.put(scope + "/approval-fault", "publish-pilot");
            const status = yield* client.status(operator, "Request");
            yield* host.restart;
            expect(yield* inspect).toEqual(before);
            expect(status).toBe(409);
            const store = yield* host.bucket;
            expect(
              yield* Effect.promise(() => store.head("release")),
            ).not.toBeNull();
            yield* Effect.promise(() => store.delete("release"));
            yield* client.accepted(operator, "Request", "reserved");
            yield* client.accepted(operator, "Cancel", "cancelled");
            yield* client.accepted(operator, "Request", "reserved");
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30000,
);

test(
  "a pilot publication during approval proof withdraws gateway offers but preserves history",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const { run, worker, env, request, put } = yield* selected(
              host,
              keys,
              scope,
              [],
            );
            yield* success(yield* run(operator, "Request"));
            const projected = Effect.gen(function* () {
              const query = yield* request(reviewer, "/p/project", {
                name: "get_environment",
              });
              query.headers.set("X-Laranja-Epoch", "99");
              const response = yield* Effect.promise(() =>
                worker.fetch(query, {
                  ...env,
                  ENVIRONMENT_SCOPE: scope,
                  ENVIRONMENT_EPOCH: "3",
                  ENVIRONMENTS: {
                    getByName: (name: string) => ({
                      fetch(input: Request) {
                        expect(input.headers.get("X-Laranja-Epoch")).toBe("3");
                        return namespace(host).getByName(name).fetch(input);
                      },
                    }),
                  },
                }),
              );
              return yield* Schema.decodeUnknownEffect(EnvironmentView)(
                yield* success(response),
              );
            });
            const before = yield* projected;
            expect(before.actions.map(({ action }) => action)).toContain(
              "Approve",
            );
            yield* put(scope + "/approval-fault", "publish-pilot");
            const changed = yield* projected;
            expect(changed.actions).toEqual([]);
            expect(changed.blockers.join(" ")).toContain("writer");
            expect(changed.history).toEqual(before.history);
            yield* Effect.promise(() => env.STORE.delete("release"));
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            for (const [actor, action] of [
              [reviewer, "Approve"],
              [runner, "Start"],
            ] as const) {
              const prior = yield* inspect;
              yield* put(scope + "/approval-fault", "publish-pilot");
              expect((yield* run(actor, action)).status).toBe(409);
              expect(yield* inspect).toEqual(prior);
              expect(
                yield* Effect.promise(() => env.STORE.head("release")),
              ).not.toBeNull();
              yield* Effect.promise(() => env.STORE.delete("release"));
              yield* success(yield* run(actor, action));
            }
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30000,
);

test(
  "the signed session must cover the proof through the final writer read",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const { target, active } = yield* access(host, keys);
            const bucket = yield* host.control;
            const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
            const token = yield* keys.token(operator, {
              iat: now - 1,
              exp: now + 60,
            });
            const session = yield* authorize(
              bucket,
              new Request("https://coordinator.test/", {
                headers: { "Cf-Access-Jwt-Assertion": token },
              }),
              { action: "Request", target },
              verifier({
                [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
              }),
            );
            const clock = yield* TestClock.make();
            const sample = (started: number, end: number) =>
              current(bucket, session, {
                started,
                writer: clock.setTime(end),
              }).pipe(Effect.provideService(Clock.Clock, clock));
            const at = now * 1000;
            const expiry = (now + 60) * 1000;
            const evidence = yield* verifyCandidate(bucket, target, at);
            const eligible = (instant: number, rules = session.rules) =>
              releaseProofValid(
                { get: () => undefined },
                { ...session, rules },
                evidence,
                instant,
              );
            const limit = active.receipt.expires;
            const extend = (expires: number) => ({
              ...session.rules,
              expiries: session.rules.expiries.map((row) =>
                row.principal === reviewer
                  ? { ...row, expires: Expiry.make(expires) }
                  : row,
              ),
            });
            expect(eligible(limit - 1)).toBe(true);
            expect(eligible(limit, extend(limit + 1))).toBe(false);
            expect(eligible(limit - 1, extend(limit - 1))).toBe(false);
            const samples = [at + 2, at + 1];
            const rewind = current(bucket, session, {
              started: at,
              writer: Effect.void,
            }).pipe(
              Effect.provideService(Clock.Clock, {
                ...clock,
                currentTimeMillis: Effect.sync(() => samples.shift() ?? at),
              }),
            );
            expect((yield* Effect.flip(rewind)).status).toBe(403);
            expect(yield* sample(at, expiry - 1)).toBe(expiry - 1);
            for (const [start, end] of [
              [at, at - 1],
              [at - 1001, at],
              [at, expiry],
            ] as const)
              expect((yield* Effect.flip(sample(start, end))).status).toBe(403);
          }).pipe(Effect.scoped),
        keys.jwks,
      );
    }).pipe(Effect.runPromise),
  30000,
);

test.each(["Request", "Approve", "Start", "view"] as const)(
  "a CONTROL replacement during the final writer read withholds %s across restart",
  (action) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* selected(host, keys, scope, []);
            if (action !== "Request")
              yield* success(yield* client.run(operator, "Request"));
            if (action === "Start")
              yield* success(yield* client.run(reviewer, "Approve"));
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const before = yield* inspect;
            const control = yield* host.control;
            const rules = Effect.promise(() => control.head(scope + "/rules"));
            const version = (yield* rules)?.version;
            yield* client.put(scope + "/approval-fault", "replace-on-writer");
            const response =
              action === "view"
                ? yield* host.request(
                    scope,
                    yield* client.request(reviewer, "/_environment", {}),
                  )
                : yield* client.run(
                    { Request: operator, Start: runner, Approve: reviewer }[
                      action
                    ],
                    action,
                  );
            expect((yield* rules)?.version).not.toBe(version);
            expect(response.status).toBe(403);
            yield* host.restart;
            expect(yield* inspect).toEqual(before);
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30_000,
);

test.each(["execution", "receipt"])(
  "direct Deliver rejects an orphaned Restore %s after restart",
  (record) =>
    drill((site, _, keys) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        // Legacy restorations did not retain the closing digest.
        const key =
          record === "execution"
            ? "handover:execution:" + pin
            : "handover:receipt:2";
        const row = (yield* site.snapshot).storage[key];
        expect(row).toBeDefined();
        yield* withRuntime(
          (host) =>
            Effect.gen(function* () {
              const client = yield* access(host, keys);
              yield* client.approve;
              yield* client.accepted(runner, "Start", "executing");
              const inspect = host
                .request(scope, new Request("https://coordinator.test/"))
                .pipe(
                  Effect.flatMap(success),
                  Effect.flatMap(
                    Schema.decodeUnknownEffect(
                      Schema.Record(Schema.String, Schema.Unknown),
                    ),
                  ),
                );
              const clean = yield* inspect;
              const load = Effect.fnUntraced(function* (
                rows: Record<string, unknown>,
              ) {
                const reply = yield* host.request(
                  scope,
                  new Request("https://coordinator.test/fixture-snapshot", {
                    method: "PUT",
                    body: yield* json(rows),
                  }),
                );
                expect(reply.status).toBe(200);
              });
              const damaged = { ...clean, [key]: row };
              yield* load(damaged);
              expect(yield* inspect).toEqual(damaged);
              yield* host.restart;
              expect(yield* inspect).toEqual(damaged);
              expect(yield* client.status(runner, "Deliver")).toBe(409);
              expect(yield* inspect).toEqual(damaged);
              yield* client.untouched;
              yield* load(clean);
              expect(yield* client.status(runner, "Deliver")).toBe(200);
            }),
          keys.jwks,
          undefined,
          "approval",
        );
      }),
    ),
  30_000,
);

test(
  "a missing Activate receipt cannot be replaced by an active fence",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* activateSite(site, host);
        const { storage } = yield* site.snapshot;
        expect(storage["handover:receipt:2"]).toBeDefined();
        yield* site.loadSnapshot({
          ...storage,
          "handover:receipt:2": undefined,
        });
        expect(
          (yield* site.snapshot).storage["handover:receipt:2"],
        ).toBeUndefined();
        yield* host.restart;
        const before = yield* site.snapshot;
        expect(before.storage["handover:receipt:2"]).toBeUndefined();
        const response = yield* site.candidate.post(
          operator,
          { action: "Request", target: site.candidate.target },
          scope,
          "3",
        );
        expect(response.status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
      }),
    ),
  30000,
);

test(
  "an imported coordinator refuses a changed pilot fence during Request proof",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { fence } = yield* activateSite(site, host);
        const before = yield* site.snapshot;
        yield* site.put(scope + "/approval-fault", "publish-pilot");
        const response = yield* site.candidate.post(
          operator,
          {
            action: "Request",
            target: site.candidate.target,
          },
          scope,
          "3",
        );
        expect(response.status).toBe(409);
        expect(yield* site.readRelease).not.toEqual(fence);
        expect((yield* site.snapshot).storage).toEqual(before.storage);
      }),
    ),
  30_000,
);

test(
  "an identical pilot rewrite during proof consumes no signed Import execution",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.stage(site.importOrder);
        expect((yield* site.approve(pin)).status).toBe(200);
        const before = yield* site.snapshot;
        yield* site.put(scope + "/approval-fault", "rewrite-pilot");
        const response = yield* site.submit(operator, pin);
        const latest = yield* site.readRelease;
        expect(latest.text).toBe(site.bytes);
        expect(latest.version).not.toBe(site.firstVersion);
        expect(response.status).toBe(409);
        yield* host.restart;
        expect((yield* site.snapshot).storage).toEqual(before.storage);
        yield* site.importPilot;
      }),
    ),
  30_000,
);

test.each(["candidate", "requester"] as const)(
  "a signed Deliver proof stops at the %s expiry with Start committed and the provider untouched",
  (first) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            const { active, rules, target } = client;
            const expires = active.receipt.expires;
            const at = first === "requester" ? expires - 60_000 : expires;
            yield* client.configure({
              ...rules,
              expiries: rules.expiries.map(({ principal }) => ({
                principal,
                expires:
                  principal === operator && first === "requester"
                    ? at
                    : expires + 60_000,
              })),
            });
            yield* client.accepted(operator, "Request", "reserved");
            yield* client.accepted(reviewer, "Approve", "approved");
            yield* client.accepted(runner, "Start", "executing");
            const rows = yield* Schema.decodeUnknownEffect(
              Schema.Record(Schema.String, Schema.Unknown),
            )(
              yield* success(
                yield* host.request(
                  scope,
                  new Request("https://coordinator.test/"),
                ),
              ),
            );
            const bucket = yield* host.control;
            // Exercise each independent acknowledgement cutoff after the
            // original proof expires. No archive is needed for readback.
            const grantExpiry = expires + 60_000;
            const tokenExpiry =
              Math.ceil(expires / 1000) + (first === "candidate" ? 30 : 120);
            const session = yield* authorize(
              bucket,
              new Request("https://coordinator.test/", {
                headers: {
                  "Cf-Access-Jwt-Assertion": yield* keys.token(runner, {
                    exp: tokenExpiry,
                  }),
                },
              }),
              { action: "Deliver", target },
              verifier({
                [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
              }),
            );
            const proof = yield* verifyCandidate(
              bucket,
              target,
              yield* Clock.currentTimeMillis,
            );
            const valid = (time: number) =>
              releaseProofValid(
                { get: (key) => rows[key] },
                session,
                proof,
                time,
              );
            expect(session.authority.expires).toBeGreaterThan(at);
            expect(valid(at - 1)).toBe(true);
            expect(valid(at)).toBe(false);
            const limit = Math.min(grantExpiry, tokenExpiry * 1000);
            expect(authorityTime(session, limit - 1, at)).toBe(limit - 1);
            expect(
              authorityTime(session, limit - 2, limit - 1),
            ).toBeUndefined();
            expect(authorityTime(session, limit, limit - 1)).toBeUndefined();
            // Simulate expiry during predecessor replay, after the last
            // asynchronous proof and policy reads but before the first write.
            yield* client.put(scope + "/fixture-time", { phase: "commit", at });
            expect(yield* client.status(runner, "Deliver")).toBe(403);
            yield* client.untouched;
            yield* client.put(scope + "/fixture-time", {
              phase: "command",
              at,
            });
            expect(yield* client.status(runner, "Deliver")).toBe(
              first === "candidate" ? 409 : 403,
            );
            yield* client.untouched;
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30_000,
);

test(
  "Start refuses an occupied generation or drifted predecessor before reserving delivery",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const store = yield* host.bucket;
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const client = yield* access(host, keys);
            yield* client.approve;
            const before = yield* inspect;
            const switched = Target.make({
              ...client.target,
              generation: Target.fields.generation.make(1),
            });
            const encoded = yield* Schema.encodeEffect(
              Schema.fromJsonString(Target),
            )(switched);
            for (const key of [pointerKey(scope), manifestKey(switched)]) {
              yield* Effect.promise(() => store.put(key, "{}"));
              expect(yield* client.status(runner, "Start")).toBe(409);
              expect(yield* inspect).toEqual(before);
              yield* Effect.promise(() => store.delete(key));
            }
            yield* client.put(scope + "/approval-fault", "occupy-during-proof");
            expect(yield* client.status(runner, "Start")).toBe(409);
            expect(yield* inspect).toEqual(before);
            expect(
              yield* Effect.promise(() => store.head(manifestKey(switched))),
            ).not.toBeNull();
            yield* Effect.promise(() =>
              store.put(manifestKey(switched), encoded),
            );
            yield* client.accepted(runner, "Start", "executing");
            expect(yield* client.status(runner, "Deliver")).toBe(200);
            yield* client.put(scope + "/observation", {
              target: switched,
              observer,
              observedAt: yield* Clock.currentTimeMillis,
              healthy: true,
            });
            expect(
              (yield* client.post(observer, {
                action: "Observe",
                target: switched,
              })).status,
            ).toBe(200);
            const next = yield* access(
              host,
              keys,
              Generation.make(1),
              Target.fields.operation.make("other"),
            );
            yield* next.approve;
            const approved = yield* inspect;
            yield* Effect.promise(() => store.delete(manifestKey(switched)));
            expect(yield* next.status(runner, "Start")).toBe(409);
            expect(yield* inspect).toEqual(approved);
            yield* next.accepted(operator, "Cancel", "cancelled");
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30000,
);

test.each(["Cancel", "Observe", "refresh"])(
  "%s checks signed authority and report freshness at the SQLite boundary",
  (action) =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            const cancel = action === "Cancel";
            const who = cancel ? operator : observer;
            const target = cancel
              ? client.target
              : Target.make({
                  ...client.target,
                  generation: Target.fields.generation.make(1),
                });
            yield* client.approve;
            if (!cancel) {
              yield* client.accepted(runner, "Start", "executing");
              expect(yield* client.status(runner, "Deliver")).toBe(200);
            }
            const report = Effect.gen(function* () {
              const observedAt = yield* Clock.currentTimeMillis;
              yield* client.put(scope + "/observation", {
                target,
                observer,
                observedAt,
                healthy: true,
              });
              return observedAt;
            });
            if (action === "refresh") {
              yield* report;
              expect(
                (yield* client.post(observer, { action: "Observe", target }))
                  .status,
              ).toBe(200);
            }
            const observedAt = cancel
              ? yield* Clock.currentTimeMillis
              : yield* report;
            const exp = Math.floor(observedAt / 1000) + 10;
            const at = exp * 1000;
            const refresh = action === "refresh";
            const signed = Effect.fnUntraced(function* (short = false) {
              const request = new Request(
                "https://coordinator.test/" + (refresh ? "_observation" : ""),
                {
                  method: "POST",
                  body: yield* json(
                    refresh ? { target, observedAt } : { action, target },
                  ),
                  headers: {
                    "Cf-Access-Jwt-Assertion": yield* keys.token(
                      who,
                      short ? { exp } : {},
                    ),
                  },
                },
              );
              return (yield* host.request(scope, request)).status;
            });
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const before = yield* inspect;
            if (!cancel) {
              const rows = yield* Schema.decodeUnknownEffect(
                Schema.Record(Schema.String, Schema.Unknown),
              )(before);
              const load = Effect.fnUntraced(function* (value: unknown) {
                const response = yield* host.request(
                  scope,
                  new Request("https://coordinator.test/fixture-snapshot", {
                    method: "PUT",
                    body: yield* json(value),
                  }),
                );
                expect(response.status).toBe(200);
              });
              const invalid = {
                ...rows,
                ["recovery:reconcile:" + target.operation]: {
                  target,
                  operator,
                  acknowledgedAt: observedAt,
                  authority: { expires: observedAt, policyVersion: "expired" },
                },
              };
              yield* load(invalid);
              expect(yield* signed()).toBe(409);
              expect(yield* inspect).toEqual(invalid);
              yield* load(rows);
            }
            const advance = (at: number) =>
              client.put(scope + "/fixture-time", { phase: "commit", at });
            yield* advance(at);
            expect(yield* signed(true)).toBe(403);
            if (!cancel) {
              yield* advance(observedAt + 30_001);
              expect(yield* signed()).toBe(409);
            }
            yield* client.configure({
              ...client.rules,
              expiries: client.rules.expiries.map((row) =>
                row.principal === who ? { ...row, expires: at } : row,
              ),
            });
            yield* advance(at);
            expect(yield* signed()).toBe(403);
            yield* host.restart;
            expect(yield* inspect).toEqual(before);
            yield* advance(at - 1);
            expect(yield* signed()).toBe(200);
            expect(yield* signed()).toBe(200);
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30000,
);

test(
  "SQLite admissions and acknowledgement require authority through the commit sample",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            const expires = client.active.receipt.expires;
            yield* client.configure({
              ...client.rules,
              expiries: client.rules.expiries.map(({ principal }) => ({
                principal,
                expires: expires + 60_000,
              })),
            });
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const expire = (at: number) =>
              client.put(scope + "/fixture-time", { phase: "commit", at });
            const sessionExpires =
              Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60;
            const expireSession = Effect.fnUntraced(function* (
              who: string,
              action: "Request" | "Deliver",
              phase: "commit" | "pending" = "commit",
            ) {
              yield* client.put(scope + "/fixture-time", {
                phase,
                at: sessionExpires * 1000,
              });
              const request = new Request("https://coordinator.test/", {
                method: "POST",
                body: yield* json({ action, target: client.target }),
                headers: {
                  "Cf-Access-Jwt-Assertion": yield* keys.token(who, {
                    exp: sessionExpires,
                  }),
                },
              });
              expect((yield* host.request(scope, request)).status).toBe(403);
            });
            yield* expireSession(operator, "Request");
            expect(yield* inspect).toEqual({});
            for (const [actor, action, result] of [
              [operator, "Request", "reserved"],
              [reviewer, "Approve", "approved"],
              [runner, "Start", "executing"],
            ] as const) {
              const before = yield* inspect;
              yield* expire(expires);
              expect(yield* client.status(actor, action)).toBe(403);
              yield* host.restart;
              expect(yield* inspect).toEqual(before);
              yield* client.accepted(actor, action, result);
            }
            yield* client.untouched;
            yield* expireSession(runner, "Deliver");
            yield* client.untouched;
            yield* expireSession(runner, "Deliver", "pending");
            expect(yield* inspect).toMatchObject({
              applied: null,
              pending: { generation: 1 },
            });
            yield* expire(expires + 60_000);
            expect(yield* client.status(runner, "Deliver")).toBe(403);
            yield* host.restart;
            const switched = { ...client.target, generation: 1 };
            expect(yield* inspect).toMatchObject({
              applied: null,
              pending: switched,
            });
            expect(yield* client.status(runner, "Deliver")).toBe(200);
            expect(yield* inspect).toMatchObject({ applied: switched });
            const provider = yield* host.provider;
            const response = yield* Effect.promise(() =>
              provider
                .get(provider.idFromName(scope))
                .fetch("https://provider.test/"),
            );
            expect(
              yield* Effect.promise<unknown>(() => response.json()),
            ).toEqual({
              attempts: 1,
              switches: 1,
              target: switched,
            });
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30_000,
);

test(
  "Deliver checks ownership after proof and before acknowledging a pending switch without its archive",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            const inspect = host
              .request(scope, new Request("https://coordinator.test/"))
              .pipe(Effect.flatMap(success));
            const deliver = client.status(runner, "Deliver");
            yield* client.approve;
            yield* client.accepted(runner, "Start", "executing");
            const before = yield* inspect;
            yield* client.put(scope + "/approval-fault", "publish-pilot");
            expect(yield* deliver).toBe(409);
            expect(yield* inspect).toEqual(before);
            const store = yield* host.bucket;
            yield* Effect.promise(() => store.delete("release"));
            yield* client.untouched;

            yield* client.put(
              scope + "/approval-fault",
              "replace-after-provider",
            );
            expect(yield* deliver).toBe(403);
            const pending = yield* inspect;
            const switched = { ...client.target, generation: 1 };
            expect(pending).toMatchObject({ applied: null, pending: switched });
            expect(pending).not.toHaveProperty("appliedAt");
            yield* host.restart;
            const control = yield* host.control;
            for (const key of [
              activeCandidateKey(scope),
              verifiedEvidenceKey(scope, client.active.evidence),
              staticArtifactKey(scope, client.active.receipt.artifactDigest),
            ])
              yield* Effect.promise(() => control.delete(key));
            for (const [fault, status] of [
              ["replace-after-provider", 403],
              ["publish-after-provider", 409],
            ] as const) {
              yield* client.put(scope + "/approval-fault", fault);
              expect(yield* deliver).toBe(status);
              expect(yield* inspect).toEqual(pending);
            }
            const reopened = yield* host.bucket;
            yield* Effect.promise(() => reopened.delete("release"));
            // A matching provider and desired pointer alone cannot prove
            // this coordinator dispatched the operation.
            const saved = yield* Schema.decodeUnknownEffect(
              Schema.Record(Schema.String, Schema.Unknown),
            )(pending);
            const load = Effect.fnUntraced(function* (record: unknown) {
              const reply = yield* host.request(
                scope,
                new Request("https://coordinator.test/fixture-snapshot", {
                  method: "PUT",
                  body: yield* json(record),
                }),
              );
              expect(reply.status).toBe(200);
            });
            const execution = yield* Schema.decodeEffect(Target)(switched);
            const reconcile = client.recovery(operator, "Reconcile", execution);
            for (const row of [undefined, { ...switched, unexpected: true }]) {
              yield* load({ ...saved, pending: row });
              yield* host.restart;
              const damaged = yield* inspect;
              expect(yield* deliver).toBe(row ? 500 : 409);
              expect((yield* reconcile).status).toBe(409);
              expect(yield* inspect).toEqual(damaged);
            }
            const key = "Start:" + switched.operation;
            const start = yield* Schema.decodeUnknownEffect(JournalEntry)(
              saved[key],
            );
            const stale = {
              ...saved,
              [key]: {
                ...start,
                input: {
                  ...start.input,
                  action: { ...start.input.action, fresh: false },
                },
              },
            };
            yield* load(stale);
            expect(yield* deliver).toBe(409);
            expect((yield* reconcile).status).toBe(409);
            expect(yield* inspect).toEqual(stale);
            const conflict = {
              ...saved,
              ["recovery:reconcile:" + switched.operation]: {},
            };
            yield* load(conflict);
            yield* host.restart;
            expect(yield* deliver).toBe(409);
            expect((yield* reconcile).status).toBe(409);
            expect(yield* inspect).toEqual(conflict);
            const { pending: _, ...prior } = saved;
            for (const acknowledge of [
              deliver,
              reconcile.pipe(Effect.map((reply) => reply.status)),
            ]) {
              for (const fault of ["drop-pending", "replace-pending"]) {
                yield* load(saved);
                yield* client.put(scope + "/approval-fault", fault);
                expect(yield* acknowledge).toBe(409);
                yield* host.restart;
                expect(yield* inspect).toEqual(
                  fault === "drop-pending"
                    ? prior
                    : {
                        ...prior,
                        pending: { ...switched, operation: "other" },
                      },
                );
              }
            }
            const resumed = yield* host.control;
            yield* Effect.promise(() =>
              resumed.delete(scope + "/approval-fault"),
            );
            yield* load(saved);
            expect(yield* deliver).toBe(200);
            const acknowledged = yield* inspect;
            expect(acknowledged).toMatchObject({ applied: switched });
            expect(acknowledged).not.toHaveProperty("pending");
            expect(yield* deliver).toBe(200);
            expect(yield* inspect).toEqual(acknowledged);
            const provider = yield* host.provider;
            const status = yield* Effect.promise(() =>
              provider
                .get(provider.idFromName(scope))
                .fetch("https://provider.test/"),
            );
            expect(yield* Effect.promise<unknown>(() => status.json())).toEqual(
              {
                attempts: 1,
                switches: 1,
                target: switched,
              },
            );
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30_000,
);
