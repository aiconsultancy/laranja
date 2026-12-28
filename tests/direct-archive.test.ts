import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Fiber, Schema } from "effect";

import {
  archiveDirectSite,
  directArchiveReader,
  directRegistration,
  DirectSiteArchive,
  DirectSiteBinding,
  type DirectSiteView,
  reviewDirectSite,
} from "../src/hosts/direct-site.ts";
import { bundleDigest } from "../src/hosts/import-site.ts";
import { observation, ObservationInput } from "../src/hosts/observation.ts";
import { load } from "../src/hosts/preview-receipt.ts";
import { initialState, State } from "../src/release/index.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

type Revision<T extends Brand.Brand<"DirectObservationRevision">> = T;
export type Contract = Revision<
  NonNullable<typeof DirectSiteView.Type.observationRevision>
>;
const scope = { organizationId: "studio", projectId: "marketing" };
const destination = {
  ...scope,
  serviceId: "welcome",
  environment: "production",
  origin: "https://site.example.org",
} as const;
const binding = {
  ...destination,
  revision: 1,
  policy: {
    ...policy,
    changeScope: scope,
    members: [
      ...policy.members,
      { principal: "user:second", team: "ops" },
      { principal: "user:check", team: "build" },
    ],
  },
  testsRequired: false,
  lockedTestsRequired: false,
};
const snapshot = { ...destination, revision: 1, release: initialState };
const archiveSnapshot = { ...snapshot, observationRevision: 0 };
const request = (token = owner) =>
  new Request(destination.origin, {
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
const bytes = (text: string) => new TextEncoder().encode(text);
const html = bytes("<h1>Welcome</h1>");
const css = bytes("body{color:navy}");
const plan = {
  ...destination,
  generation: 0,
  artifactDigest: bundleDigest(html, css),
};
const upload = {
  "index.html": new Blob([html]),
  "styles.css": new Blob([css]),
};
const setup = () => {
  const { env, values } = fixture();
  const store = { ...env.STORE };
  const site = {
    binding,
    store,
    state: () => Effect.succeed(snapshot),
    archiveStateNow: () => archiveSnapshot,
  };
  const host = { current: () => [site], verify: authorize };
  const review = reviewDirectSite(host, request(), plan, upload);
  return { env, site, store, values, host, review };
};

test("archive the public folder once and read the original bytes with the existing static loader", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, store, values } = setup();
      const page = Bun.file(
        new URL("../examples/welcome/index.html", import.meta.url),
      );
      const style = Bun.file(
        new URL("../examples/welcome/styles.css", import.meta.url),
      );
      const pageBytes = yield* Effect.promise(() => page.bytes());
      const styleBytes = yield* Effect.promise(() => style.bytes());
      const input = {
        ...plan,
        artifactDigest: bundleDigest(pageBytes, styleBytes),
      };
      const folder = { "index.html": page, "styles.css": style };
      const view = yield* reviewDirectSite(host, request(), input, folder);
      expect(values.size).toBe(0);
      const archive = archiveDirectSite(host, request(), view, folder);
      const result = yield* archive;
      expect(result.archived).toBe(true);
      expect(view).toEqual(result.view);
      const codec = Schema.fromJsonString(DirectSiteArchive);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(result),
        ),
      ).toEqual(result);
      expect(view.tests).toBe("Not run");
      const first = [...values.entries()];
      expect(first).toHaveLength(1);
      expect(first[0]?.[0]).toMatch(
        /^direct\/[a-f0-9]{64}\/assets\/[a-f0-9]{64}$/,
      );
      const registered = yield* Schema.decodeEffect(DirectSiteBinding)(binding);
      const reader = directArchiveReader(store, registered);
      const saved = yield* load(reader, input.artifactDigest);
      expect(saved?.html.equals(pageBytes)).toBe(true);
      expect(saved?.css?.equals(styleBytes)).toBe(true);
      expect(yield* load(store, input.artifactDigest)).toBeUndefined();
      for (const patch of [
        { serviceId: "sibling" },
        { origin: "https://other.example.org" },
        { revision: 2 },
      ]) {
        const other = yield* Schema.decodeEffect(DirectSiteBinding)({
          ...binding,
          ...patch,
        });
        expect(
          yield* load(directArchiveReader(store, other), input.artifactDigest),
        ).toBeUndefined();
      }
      expect(yield* archive).toEqual(result);
      expect([...values.entries()]).toEqual(first);
    }),
  ));

test("pin the bundle encoding for absent and empty CSS", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, store, values } = setup();
      const reader = directArchiveReader(
        store,
        yield* Schema.decodeEffect(DirectSiteBinding)(binding),
      );
      for (const [style, expected, body] of [
        [
          null,
          "9904f2f298d213a9fa062078f50962ea91be228936844ffb5885efcd056f4ced",
          '{"html":"PGgxPldlbGNvbWU8L2gxPg==","css":null}',
        ],
        [
          bytes(""),
          "0d8d6ee49d4a891209cee82f5374b7f5b428d77a58931549a2937becbf430af8",
          '{"html":"PGgxPldlbGNvbWU8L2gxPg==","css":""}',
        ],
      ] as const) {
        const files = {
          "index.html": upload["index.html"],
          ...(style === null ? {} : { "styles.css": new Blob([style]) }),
        };
        const view = yield* reviewDirectSite(
          host,
          request(),
          { ...plan, artifactDigest: expected },
          files,
        );
        yield* archiveDirectSite(host, request(), view, files);
        expect([...values.values()]).toContain(body);
        const saved = yield* load(reader, view.input.artifactDigest);
        expect(saved?.html.equals(html)).toBe(true);
        expect(saved?.css === null ? null : saved?.css?.length).toBe(
          style === null ? null : 0,
        );
      }
      expect(values.size).toBe(2);
    }),
  ));

test("separate service registrations share no assets even on the same store", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { site, host, store, values, review } = setup();
      const view = yield* review;
      yield* archiveDirectSite(host, request(), view, upload);
      const target = {
        ...destination,
        projectId: "another",
        organizationId: "second",
      };
      const registration = {
        ...binding,
        ...target,
        policy: {
          ...binding.policy,
          changeScope: {
            organizationId: target.organizationId,
            projectId: target.projectId,
          },
        },
      };
      const bound = { ...snapshot, ...target };
      const state = () => Effect.succeed(bound);
      const other = {
        ...host,
        current: () => [
          {
            ...site,
            binding: registration,
            archiveStateNow: () => ({ ...bound, observationRevision: 1 }),
            state,
          },
        ],
      };
      const sibling = yield* reviewDirectSite(
        other,
        request(),
        { ...plan, ...target },
        upload,
      );
      expect(
        (yield* Effect.flip(archiveDirectSite(other, request(), view, upload)))
          .reason,
      ).toBe("denied");
      const reader = directArchiveReader(
        store,
        yield* Schema.decodeEffect(DirectSiteBinding)(registration),
      );
      expect(yield* load(reader, plan.artifactDigest)).toBeUndefined();
      yield* archiveDirectSite(other, request(), sibling, upload);
      expect(values.size).toBe(2);
      expect(
        (yield* load(reader, plan.artifactDigest))?.html.equals(html),
      ).toBe(true);
    }),
  ));

test("reject a changed review, signed caller, bytes or effective test gate", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site, values, review } = setup();
      const view = yield* review;
      for (const token of [
        "invalid",
        yield* Effect.promise(() => sign("reader")),
        yield* Effect.promise(() => sign("second")),
      ]) {
        expect(
          (yield* Effect.flip(
            archiveDirectSite(host, request(token), view, upload),
          )).reason,
        ).toBe("denied");
      }
      for (const [invalid, reason] of [
        [{ ...view, tests: "passed" }, "denied"],
        [{ ...view, approval: true }, "denied"],
        [{ ...view, input: { ...plan, generation: 1 } }, "stale"],
        [{ ...view, revision: 2 }, "stale"],
        [{ ...view, application: "b".repeat(64) }, "stale"],
        [{ ...view, observationRevision: 1 }, "stale"],
        [{ ...view, observationRevision: -1 }, "denied"],
        [{ ...view, serving: { ...view.serving, status: "healthy" } }, "stale"],
      ] as const) {
        expect(
          (yield* Effect.flip(
            archiveDirectSite(host, request(), invalid, upload),
          )).reason,
        ).toBe(reason);
      }
      expect(
        (yield* Effect.flip(
          archiveDirectSite(host, request(), view, {
            ...upload,
            "index.html": new Blob(["edited"]),
          }),
        )).reason,
      ).toBe("invalid-upload");
      for (const change of [
        { testsRequired: true },
        { lockedTestsRequired: true },
      ]) {
        const held = {
          ...host,
          current: () => [{ ...site, binding: { ...binding, ...change } }],
        };
        const blocked = yield* reviewDirectSite(held, request(), plan, upload);
        expect(blocked.next).toBe("provide-test-evidence");
        for (const input of [blocked, view])
          expect(
            (yield* Effect.flip(
              archiveDirectSite(held, request(), input, upload),
            )).reason,
          ).toBe("denied");
      }
      expect(values.size).toBe(0);
    }),
  ));

test("compare current resources, policy, scope and release again at create dispatch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const changed = {
        ...snapshot,
        release: {
          current: plan.artifactDigest,
          generation: 1,
          previous: null,
        },
      };
      const absent = { archiveStateNow: () => null };
      for (const patch of [
        absent,
        { archiveStateNow: () => ({ ...archiveSnapshot, revision: 2 }) },
        { archiveStateNow: () => ({ ...archiveSnapshot, serviceId: "other" }) },
        { archiveStateNow: () => ({ ...changed, observationRevision: 0 }) },
        { state: () => Effect.succeed(changed) },
        { binding: { ...binding, revision: 2 } },
        { binding: { ...binding, lockedTestsRequired: true } },
        { binding: { ...binding, policy: { ...binding.policy, members: [] } } },
        { store: fixture().env.STORE },
      ]) {
        const { site, store, env, host, values, review } = setup();
        let reads = 0;
        store.get = (key) => {
          if (key.startsWith("direct/")) reads++;
          return env.STORE.get(key);
        };
        const racing = {
          ...host,
          current: () => (reads ? [{ ...site, ...patch }] : [site]),
        };
        const failure = yield* Effect.flip(
          archiveDirectSite(racing, request(), yield* review, upload),
        );
        expect(failure.reason).toBe(patch === absent ? "unavailable" : "stale");
        expect(reads).toBe(1);
        expect(values.size).toBe(0);
      }
    }),
  ));

test("archive requires a stable observation revision even if the report is missing", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { site, host, review, values } = setup();
      const { binding, state, store } = site;
      const readOnly = { ...host, current: () => [{ binding, state, store }] };
      const view = yield* reviewDirectSite(readOnly, request(), plan, upload);
      expect(view.observationRevision).toBeUndefined();
      expect(Schema.is(DirectSiteArchive)({ archived: true, view })).toBe(
        false,
      );
      expect(
        (yield* Effect.flip(
          archiveDirectSite(readOnly, request(), view, upload),
        )).reason,
      ).toBe("unavailable");
      let revision = 0;
      const changing = {
        ...host,
        current: () => [
          {
            ...site,
            archiveStateNow: () => ({
              ...snapshot,
              observationRevision: revision++,
            }),
          },
        ],
      };
      expect(
        (yield* Effect.flip(
          archiveDirectSite(changing, request(), yield* review, upload),
        )).reason,
      ).toBe("stale");
      expect(revision).toBe(2);
      expect(values.size).toBe(0);
    }),
  ));

test("a thrown dispatch check refuses the write and a final rebind refuses confirmation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const fault of ["directory", "snapshot", "rebind"]) {
        const { site, host, store, env, review } = setup();
        let reads = 0;
        let puts = 0;
        store.get = (key) => {
          if (key.startsWith("direct/")) reads++;
          return env.STORE.get(key);
        };
        store.put = (...args) => {
          puts++;
          return env.STORE.put(...args);
        };
        const current = () => {
          if (reads && fault === "directory") throw new Error("directory");
          if (reads && fault === "snapshot")
            return [
              {
                ...site,
                archiveStateNow: () => {
                  throw new Error("snapshot");
                },
              },
            ];
          if (reads === 2 && fault === "rebind")
            return [{ ...site, binding: { ...binding, revision: 2 } }];
          return [site];
        };
        const failure = yield* Effect.flip(
          archiveDirectSite(
            { ...host, current },
            request(),
            yield* review,
            upload,
          ),
        );
        expect(failure.reason).toBe(
          fault === "rebind" ? "stale" : "unavailable",
        );
        expect(puts).toBe(fault === "rebind" ? 1 : 0);
        expect(reads).toBe(puts + 1);
      }
    }),
  ));

const withClock = (clock: Clock.Clock, now: () => number) =>
  Effect.provideService(Clock.Clock, {
    currentTimeMillis: Effect.sync(now),
    currentTimeMillisUnsafe: now,
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
    sleep: (duration) => clock.sleep(duration),
  });

test("expired or superseded reports at dispatch and confirmation require a fresh review", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const reporter = yield* authorize(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          binding.policy,
        ),
        request(yield* Effect.promise(() => sign("check"))),
      );
      const registered = yield* Schema.decodeEffect(DirectSiteBinding)(binding);
      const current = bundleDigest(bytes("previous"), null);
      const release = yield* Schema.decodeEffect(State)({
        generation: 3,
        current,
        previous: null,
      });
      const bound = { ...snapshot, release };
      for (const [delay, change] of [
        [1, "expiry"],
        [2, "expiry"],
        [1, "replace"],
        [2, "replace"],
        [1, "write"],
      ] as const) {
        const { store, site, env, host, values } = setup();
        // The synthetic store commits synchronously. Advance the registration
        // counter with the journal write before returning its promise.
        let observationRevision = 0;
        store.put = (key, body, options) => {
          const previous = values.get(key);
          const result = env.STORE.put(key, body, options);
          if (
            key.startsWith("observation-journals/") &&
            values.get(key) !== previous
          )
            observationRevision++;
          return result;
        };
        const observer = observation(
          store,
          reporter,
          () => Effect.succeed(release),
          directRegistration(registered),
        );
        const { target } = yield* observer.get({});
        const start = (yield* Clock.currentTimeMillis) - 1000;
        yield* observer.report(
          yield* Schema.decodeEffect(ObservationInput)({
            target,
            generation: 3,
            current,
            measuredAt: start,
            result: { kind: "served", digest: current },
          }),
        );
        const state = () => Effect.succeed(bound);
        const deployed = {
          ...host,
          current: () => [
            {
              ...site,
              state,
              archiveStateNow: () => ({ ...bound, observationRevision }),
            },
          ],
        };
        const view = yield* reviewDirectSite(
          deployed,
          request(),
          { ...plan, generation: 3 },
          upload,
        );
        expect(view.serving.status).toBe("healthy");
        expect(view.observationRevision === 1).toBe(true);
        const entered = Promise.withResolvers<void>();
        const resume = Promise.withResolvers<void>();
        let reads = 0;
        store.get = (key) => {
          if (
            key.startsWith("direct/") &&
            ++reads === delay &&
            change === "replace"
          ) {
            entered.resolve();
            return resume.promise.then(() => env.STORE.get(key));
          }
          return env.STORE.get(key);
        };
        if (change === "write") {
          const put = store.put.bind(store);
          store.put = async (key, body, options) => {
            const result = await put(key, body, options);
            if (key.startsWith("direct/")) {
              entered.resolve();
              await resume.promise;
            }
            return result;
          };
        }
        const now = yield* Clock.currentTimeMillis;
        const archive = archiveDirectSite(deployed, request(), view, upload);
        const attempt =
          change === "expiry"
            ? archive.pipe(
                withClock(clock, () => (reads >= delay ? start + 60000 : now)),
              )
            : archive;
        const fiber = yield* attempt.pipe(Effect.flip, Effect.forkChild);
        if (change !== "expiry") {
          yield* Effect.promise(() => entered.promise);
          yield* observer.report(
            yield* Schema.decodeEffect(ObservationInput)({
              target,
              generation: 3,
              current,
              measuredAt: yield* Clock.currentTimeMillis,
              result:
                change === "write"
                  ? { kind: "served", digest: current }
                  : { kind: "failed", status: 503 },
            }),
          );
          expect(observationRevision).toBe(2);
          resume.resolve();
        }
        const failure = yield* Fiber.join(fiber);
        expect(failure.reason).toBe("stale");
        expect(reads).toBe(delay);
        expect(
          [...values.keys()].filter((k) => k.startsWith("direct/")),
        ).toHaveLength(change === "write" ? 1 : delay - 1);
      }
    }),
  ));

test("the signed session must outlive the last asynchronous read before dispatch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const now = yield* Clock.currentTimeMillis;
      const { host, values, review, store, env } = setup();
      let elapsed = 0;
      store.get = (key) => {
        if (key.startsWith("direct/")) elapsed = 30_000;
        return env.STORE.get(key);
      };
      const jwt = yield* Effect.promise(() =>
        sign("owner", {
          iat: Math.floor(now / 1000),
          exp: Math.floor(now / 1000) + 30,
        }),
      );
      const archive = archiveDirectSite(
        host,
        request(jwt),
        yield* review,
        upload,
      );
      const denied = yield* Effect.flip(
        archive.pipe(withClock(clock, () => now + elapsed)),
      );
      expect(denied.reason).toBe("denied");
      expect(values.size).toBe(0);
    }),
  ));

test("recover a lost acknowledgement with fresh checks and independent readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, store, env, values, review } = setup();
      let creates = 0;
      let checks = 0;
      const verify: typeof authorize = (policy, request) => {
        checks++;
        return authorize(policy, request);
      };
      const folder = { ...upload };
      store.put = async (key, body, options) => {
        expect(options).toEqual({ onlyIf: { etagDoesNotMatch: "*" } });
        creates++;
        await env.STORE.put(key, body, options);
        folder["index.html"] = new Blob(["changed after capture"]);
        throw new Error("reply lost");
      };
      const view = yield* review;
      const result = yield* archiveDirectSite(
        { ...host, verify },
        request(),
        view,
        folder,
      );
      expect(checks).toBe(4);
      expect(result.archived).toBe(true);
      expect(yield* archiveDirectSite(host, request(), view, upload)).toEqual(
        result,
      );
      expect(creates).toBe(1);
      expect(values.size).toBe(1);
    }),
  ));

test("a throw after a synchronous commit requires fresh access and byte readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const rebind of [false, true]) {
        const { host, site, store, env, values, review } = setup();
        let reads = 0;
        let verified = 0;
        let committed = false;
        const verify: typeof authorize = (policy, req) => {
          if (committed) verified++;
          return authorize(policy, req);
        };
        store.get = (key) => {
          if (committed && key.startsWith("direct/")) reads++;
          return env.STORE.get(key);
        };
        store.put = (key, body) => {
          values.set(key, body);
          committed = true;
          throw new Error("reply lost");
        };
        const changed = { ...snapshot, revision: 2 };
        const rebound = {
          ...site,
          binding: { ...binding, revision: 2 },
          state: () => Effect.succeed(changed),
          archiveStateNow: () => ({ ...changed, observationRevision: 0 }),
        };
        const current = () => (committed && rebind ? [rebound] : [site]);
        const archive = archiveDirectSite(
          { ...host, verify, current },
          request(),
          yield* review,
          upload,
        );
        if (rebind) expect((yield* Effect.flip(archive)).reason).toBe("stale");
        else expect((yield* archive).archived).toBe(true);
        expect(verified).toBe(2);
        expect(reads).toBe(rebind ? 0 : 1);
        expect(values.size).toBe(1);
      }
    }),
  ));

test("a missing, corrupt or unconfirmed object never earns success or an overwrite", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const [fault, reason] of [
        ["get", "unavailable"],
        ["lost", "archive-missing"],
        ["partial", "archive-conflict"],
        ["malformed", "archive-conflict"],
        ["reordered", "archive-conflict"],
        ["absent", "archive-missing"],
      ] as const) {
        const { host, values, store, env, review } = setup();
        let creates = 0;
        store.get = (key) =>
          fault === "get" && key.startsWith("direct/")
            ? Promise.reject(new Error("unavailable"))
            : env.STORE.get(key);
        store.put = async (key, body) => {
          creates++;
          if (fault === "partial") values.set(key, body.slice(0, 12));
          if (fault === "malformed") values.set(key, "x".repeat(body.length));
          if (fault === "reordered") {
            const reordered =
              "{" + body.slice(1, -1).split(",").reverse().join(",") + "}";
            values.set(key, reordered);
          }
          if (fault === "lost") throw new Error("unavailable");
          return {};
        };
        const archive = archiveDirectSite(
          host,
          request(),
          yield* review,
          upload,
        );
        expect((yield* Effect.flip(archive)).reason).toBe(reason);
        expect(creates).toBe(fault === "get" ? 0 : 1);
        if (fault === "reordered") {
          const registered =
            yield* Schema.decodeEffect(DirectSiteBinding)(binding);
          const saved = yield* load(
            directArchiveReader(store, registered),
            plan.artifactDigest,
          );
          expect(saved?.html.equals(html)).toBe(true);
          expect(saved?.css?.equals(css)).toBe(true);
        }
        if (values.size) {
          const prior = [...values.entries()];
          expect((yield* Effect.flip(archive)).reason).toBe(reason);
          expect(creates).toBe(1);
          expect([...values.entries()]).toEqual(prior);
        }
      }
    }),
  ));

test("a competing create can win, but a revoked grant cannot confirm or retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const revoke of [true, false]) {
        const { host, store, site, values, review } = setup();
        let revoked = false;
        const racing = {
          ...host,
          current: () =>
            revoked
              ? [
                  {
                    ...site,
                    binding: {
                      ...binding,
                      policy: { ...binding.policy, members: [] },
                    },
                  },
                ]
              : [site],
        };
        store.put = async (key, body, options) => {
          expect(options).toEqual({ onlyIf: { etagDoesNotMatch: "*" } });
          values.set(key, body);
          revoked = revoke;
          return null;
        };
        const archive = archiveDirectSite(
          racing,
          request(),
          yield* review,
          upload,
        );
        if (revoke) {
          expect((yield* Effect.flip(archive)).reason).toBe("denied");
          expect((yield* Effect.flip(archive)).reason).toBe("denied");
        } else expect((yield* archive).archived).toBe(true);
        expect(values.size).toBe(1);
      }
    }),
  ));

test("withhold conflict and absence after a grant or observation changes during a read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const result of [
        "missing",
        "size",
        "bytes",
        "get-error",
        "body-error",
      ] as const) {
        for (const change of ["revoke", "observe"] as const) {
          for (const delay of result === "missing" ? [2] : [1, 2]) {
            const { host, site, review, env, store, values } = setup();
            let changed = false;
            let reads = 0;
            const guarded = {
              ...host,
              current: () => [
                {
                  ...site,
                  binding:
                    changed && change === "revoke"
                      ? {
                          ...binding,
                          policy: { ...binding.policy, members: [] },
                        }
                      : binding,
                  archiveStateNow: () => ({
                    ...archiveSnapshot,
                    observationRevision:
                      changed && change === "observe" ? 1 : 0,
                  }),
                },
              ],
            };
            const view = yield* review;
            if (delay === 1)
              yield* archiveDirectSite(host, request(), view, upload);
            store.get = async (key) => {
              const obj = await env.STORE.get(key);
              if (!key.startsWith("direct/") || ++reads !== delay) return obj;
              if ((result === "bytes" || result === "body-error") && obj)
                return {
                  ...obj,
                  arrayBuffer: async () => {
                    changed = true;
                    if (result === "body-error")
                      throw new Error("read interrupted");
                    return new ArrayBuffer(obj.size);
                  },
                };
              changed = true;
              if (result === "get-error") throw new Error("read interrupted");
              return result === "size" && obj ? { ...obj, size: 1 } : null;
            };
            const failure = yield* Effect.flip(
              archiveDirectSite(guarded, request(), view, upload),
            );
            expect(failure.reason).toBe("stale");
            expect(changed).toBe(true);
            expect(values.size).toBe(1);
          }
        }
      }
    }),
  ));

test("a read-only review cannot be upgraded to an archive request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site, values } = setup();
      const { binding, store, state } = site;
      const original = yield* reviewDirectSite(
        { ...host, current: () => [{ binding, store, state }] },
        request(),
        plan,
        upload,
      );
      expect(
        (yield* Effect.flip(
          archiveDirectSite(host, request(), original, upload),
        )).reason,
      ).toBe("stale");
      expect(values.size).toBe(0);
    }),
  ));

test("recheck the registration again in the write turn after accepting absence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, site, host, review, store, values } = setup();
      let read = false;
      let checks = 0;
      store.get = (key) => {
        if (key.startsWith("direct/")) read = true;
        return env.STORE.get(key);
      };
      const late = {
        ...host,
        current: () => (read && ++checks >= 2 ? [] : [site]),
      };
      const result = yield* Effect.flip(
        archiveDirectSite(late, request(), yield* review, upload),
      );
      expect(result.reason).toBe("denied");
      expect(checks).toBe(2);
      expect(values.size).toBe(0);
    }),
  ));
