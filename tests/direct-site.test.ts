import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  directRegistration,
  DirectSiteBinding,
  DirectSiteInput,
  DirectSiteView,
  reviewDirectSite,
} from "../src/hosts/direct-site.ts";
import { bundleDigest } from "../src/hosts/import-site.ts";
import { observation, ObservationInput } from "../src/hosts/observation.ts";
import { State, initialState } from "../src/release/index.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

type Has<Name extends string, T extends Brand.Brand<Name>> = T;
type Input = typeof DirectSiteInput.Type;
export type Contract = [
  Has<"DirectSiteBindingRevision", typeof DirectSiteBinding.Type.revision>,
  Has<"ObservationRegistration", ReturnType<typeof directRegistration>>,
  Has<"ArtifactDigest", Input["artifactDigest"]>,
  Has<"OrganizationId", Input["organizationId"]>,
  Has<"ProjectId", Input["projectId"]>,
  Has<"ReleaseOrigin", Input["origin"]>,
  Has<"DiagnosticServiceId", Input["serviceId"]>,
  Has<"ReleaseGeneration", Input["generation"]>,
  Has<"PrincipalId", typeof DirectSiteView.Type.principal>,
  Has<"DirectSiteApplication", typeof DirectSiteView.Type.application>,
];
const scope = { organizationId: "studio", projectId: "marketing" };
const destination = {
  ...scope,
  serviceId: "site",
  origin: "https://site.example.org",
  environment: "production",
} as const;
const access = {
  ...policy,
  changeScope: scope,
  members: [...policy.members, { principal: "user:check", team: "build" }],
};
const binding = {
  ...destination,
  revision: 1,
  policy: access,
  testsRequired: false,
  lockedTestsRequired: false,
};
const request = (jwt = owner, url: string = destination.origin) =>
  new Request(url, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
const bytes = (text: string) => new TextEncoder().encode(text);
const html = bytes("<h1>Welcome</h1>");
const css = bytes("body{color:navy}");
const upload = {
  "index.html": new Blob([html]),
  "styles.css": new Blob([css]),
};
const plan = {
  ...destination,
  generation: 3,
  artifactDigest: bundleDigest(html, css),
};
const live = bundleDigest(bytes("<h1>Previous</h1>"), null);
const setup = Effect.fnUntraced(function* () {
  const { env, values } = fixture();
  const state = yield* Schema.decodeEffect(State)({
    generation: 3,
    current: live,
    previous: null,
  });
  const site = {
    binding,
    store: env.STORE,
    state: () =>
      Effect.succeed({ ...destination, revision: 1, release: state }),
  };
  const host = { current: () => [site], verify: authorize };
  return { host, site, state, values };
});
test("a healthy production route and an untested folder are separate facts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site, values } = yield* setup();
      const actor = yield* authorize(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          access,
        ),
        request(yield* Effect.promise(() => sign("check"))),
      );
      const registered = yield* Schema.decodeEffect(DirectSiteBinding)(binding);
      const observer = observation(
        site.store,
        actor,
        () => site.state().pipe(Effect.map((s) => s.release)),
        directRegistration(registered),
      );
      const before = yield* observer.get({});
      yield* observer.report(
        yield* Schema.decodeEffect(ObservationInput)({
          target: before.target,
          current: live,
          generation: 3,
          measuredAt: yield* Clock.currentTimeMillis,
          result: { kind: "served", digest: live },
        }),
      );
      const saved = [...values.entries()];
      for (const change of [
        { serviceId: "another", revision: 2 },
        { serviceId: "site", revision: 2 },
        { serviceId: "another", revision: 1 },
      ]) {
        const state = () =>
          site.state().pipe(Effect.map((s) => ({ ...s, ...change })));
        const current = () => [
          { ...site, state, binding: { ...binding, ...change } },
        ];
        const fresh = yield* reviewDirectSite(
          { ...host, current },
          request(),
          { ...plan, serviceId: change.serviceId },
          upload,
        );
        expect(fresh.serving.status).toBe("unknown");
        expect(fresh.serving.measuredAt).toBeUndefined();
      }
      for (const [testsRequired, lockedTestsRequired] of [
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        const current = () => [
          {
            ...site,
            binding: { ...binding, testsRequired, lockedTestsRequired },
          },
        ];
        const view = yield* reviewDirectSite(
          { ...host, current },
          request(),
          plan,
          upload,
        );
        expect(view.tests).toBe("Not run");
        expect(view.serving.current).toBe(live);
        expect(view.serving.status).toBe("healthy");
        expect(view.serving.measuredAt).toBeDefined();
        expect(view.revision).toBe(registered.revision);
        expect(view.next).toBe(
          testsRequired || lockedTestsRequired
            ? "provide-test-evidence"
            : "review-plan",
        );
        const codec = Schema.fromJsonString(DirectSiteView);
        const encoded = yield* Schema.encodeEffect(codec)(view);
        expect(encoded).not.toContain("Welcome");
        expect(encoded).not.toContain("members");
        expect(yield* Schema.decodeEffect(codec)(encoded)).toEqual(view);
      }
      expect([...values.entries()]).toEqual(saved);
    }),
  ));
test("a first upload has unknown health and needs no repository, report or workflow", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site, values } = yield* setup();
      const emptyState = () =>
        Effect.succeed({ ...destination, revision: 1, release: initialState });
      const view = yield* reviewDirectSite(
        { ...host, current: () => [{ ...site, state: emptyState }] },
        request(),
        { ...plan, generation: 0, artifactDigest: bundleDigest(html, null) },
        { "index.html": upload["index.html"] },
      );
      expect(view.serving.reason).toBe("not-deployed");
      expect(view.serving.status).toBe("unknown");
      expect(view.tests).toBe("Not run");
      expect(values.size).toBe(0);
      const target = yield* Schema.decodeEffect(DirectSiteBinding)(binding);
      expect(yield* Schema.encodeEffect(DirectSiteBinding)(target)).toEqual(
        binding,
      );
    }),
  ));
test("deny a forged destination, visitor role, stale generation or changing host policy", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site, values } = yield* setup();
      for (const patch of [
        { environment: "preview" },
        { serviceId: "api" },
        { organizationId: "other" },
        { projectId: "finance" },
        { origin: "https://other.example.org" },
        { testsRequired: false },
        { tests: "passed" },
        { generation: -1 },
      ]) {
        const failed = yield* Effect.flip(
          reviewDirectSite(host, request(), { ...plan, ...patch }, upload),
        );
        expect(failed.reason).toBe("denied");
      }
      for (const req of [
        request("invalid"),
        request(yield* Effect.promise(() => sign("reader"))),
        request(yield* Effect.promise(() => sign("prod"))),
        request(yield* Effect.promise(() => sign("check"))),
        request(owner, "https://other.example.org"),
      ]) {
        expect(
          (yield* Effect.flip(reviewDirectSite(host, req, plan, upload)))
            .reason,
        ).toBe("denied");
      }
      expect(
        (yield* Effect.flip(
          reviewDirectSite(host, request(), { ...plan, generation: 2 }, upload),
        )).reason,
      ).toBe("stale");
      for (const update of [
        { policy: { ...access, members: [] } },
        { lockedTestsRequired: true },
        { serviceId: "other" },
      ]) {
        let reads = 0;
        const current = () => [
          {
            ...site,
            binding: reads++ === 0 ? binding : { ...binding, ...update },
          },
        ];
        expect(
          (yield* Effect.flip(
            reviewDirectSite({ ...host, current }, request(), plan, upload),
          )).reason,
        ).toBe("stale");
      }
      expect([...values.entries()]).toEqual([]);
    }),
  ));
test("only bounded, exact, static HTML and optional CSS contribute bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host } = yield* setup();
      for (const data of [
        {},
        { ...upload, "../secret": css },
        { "index.html": html },
        { "index.html": upload["index.html"] },
        { ...upload, "styles.css": new Blob(["other"]) },
      ]) {
        expect(
          (yield* Effect.flip(reviewDirectSite(host, request(), plan, data)))
            .reason,
        ).toBe("invalid-upload");
      }
    }),
  ));

test("the public local folder uses the existing bundle manifest without Git", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host } = yield* setup();
      const page = Bun.file(
        new URL("../examples/welcome/index.html", import.meta.url),
      );
      const style = Bun.file(
        new URL("../examples/welcome/styles.css", import.meta.url),
      );
      const artifactDigest = bundleDigest(
        yield* Effect.promise(() => page.slice(0, 2048).bytes()),
        yield* Effect.promise(() => style.slice(0, 2048).bytes()),
      );
      const view = yield* reviewDirectSite(
        host,
        request(),
        { ...plan, artifactDigest },
        { "styles.css": style, "index.html": page },
      );
      expect(view.input.artifactDigest).toBe(artifactDigest);
      expect(view.tests).toBe("Not run");
      expect(view.next).toBe("review-plan");
    }),
  ));
test("a matching digest cannot make an invalid file acceptable", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host } = yield* setup();
      for (const page of [
        bytes(""),
        bytes("version https://git-lfs.github.com/spec/v1"),
        new Uint8Array([0xff]),
        new Uint8Array([0]),
        new Uint8Array(2 * 1024 * 1024 + 1).fill(32),
      ]) {
        const failure = yield* Effect.flip(
          reviewDirectSite(
            host,
            request(),
            { ...plan, artifactDigest: bundleDigest(page, null) },
            { "index.html": new Blob([page]) },
          ),
        );
        expect(failure.reason).toBe("invalid-upload");
      }
      expect(
        (yield* Effect.flip(
          reviewDirectSite(
            {
              ...host,
              current: () => {
                throw new Error("offline");
              },
            },
            request(),
            plan,
            upload,
          ),
        )).reason,
      ).toBe("unavailable");
    }),
  ));

test("bind every state read to the resolved service, origin and revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site } = yield* setup();
      const original = yield* site.state();
      for (const patch of [
        { serviceId: "other" },
        { origin: "https://other.example.org" },
        { revision: 2 },
        { organizationId: "another" },
      ]) {
        const current = () => [
          { ...site, state: () => Effect.succeed({ ...original, ...patch }) },
        ];
        expect(
          (yield* Effect.flip(
            reviewDirectSite({ ...host, current }, request(), plan, upload),
          )).reason,
        ).toBe("stale");
      }
      for (const patch of [
        { serviceId: "other" },
        { origin: "https://other.example.org" },
      ]) {
        const current = () => [
          site,
          { ...site, binding: { ...binding, ...patch } },
        ];
        expect(
          (yield* Effect.flip(
            reviewDirectSite({ ...host, current }, request(), plan, upload),
          )).reason,
        ).toBe("unavailable");
      }
      for (const changeScope of [
        undefined,
        { ...scope, organizationId: "other" },
        { ...scope, projectId: "another" },
      ]) {
        const current = () => [
          {
            ...site,
            binding: { ...binding, policy: { ...access, changeScope } },
          },
        ];
        expect(
          (yield* Effect.flip(
            reviewDirectSite({ ...host, current }, request(), plan, upload),
          )).reason,
        ).toBe("unavailable");
      }
      for (const when of [2, 3]) {
        let reads = 0;
        const state = () =>
          Effect.succeed(
            ++reads >= when
              ? { ...original, release: { ...original.release, generation: 4 } }
              : original,
          );
        expect(
          (yield* Effect.flip(
            reviewDirectSite(
              { ...host, current: () => [{ ...site, state }] },
              request(),
              plan,
              upload,
            ),
          )).reason,
        ).toBe("stale");
      }
      let checks = 0;
      const verify: typeof authorize = (policy, req) =>
        authorize(policy, ++checks === 1 ? req : request("bad"));
      expect(
        (yield* Effect.flip(
          reviewDirectSite({ ...host, verify }, request(), plan, upload),
        )).reason,
      ).toBe("denied");
      expect(checks).toBe(2);
    }),
  ));

test("intrinsic Blob reads cap combined bytes even for a misleading file size", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host } = yield* setup();
      for (const style of [
        new Uint8Array(2 * 1024 * 1024).fill(32),
        bytes("version https://git-lfs.github.com/spec/v1"),
        new Uint8Array([0xff]),
        new Uint8Array([0]),
      ]) {
        const blob = new Blob([style]);
        Object.defineProperty(blob, "size", { value: 0 });
        const result = yield* Effect.flip(
          reviewDirectSite(
            host,
            request(),
            { ...plan, artifactDigest: bundleDigest(html, style) },
            { "index.html": upload["index.html"], "styles.css": blob },
          ),
        );
        expect(result.reason).toBe("invalid-upload");
      }
    }),
  ));

test("a failing reader cannot confirm a binding, and a new handle or revision requires another check", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, site } = yield* setup();
      for (const state of [
        () => {
          throw new Error("offline");
        },
        () => Effect.succeed(null),
      ]) {
        const failure = yield* Effect.flip(
          reviewDirectSite(
            { ...host, current: () => [{ ...site, state }] },
            request(),
            plan,
            upload,
          ),
        );
        expect(failure.reason).toBe("unavailable");
      }
      for (const change of [
        { store: fixture().env.STORE },
        { state: () => site.state() },
        { binding: { ...binding, revision: 2 } },
      ]) {
        let reads = 0;
        const current = () => [reads++ === 0 ? site : { ...site, ...change }];
        const failure = yield* Effect.flip(
          reviewDirectSite({ ...host, current }, request(), plan, upload),
        );
        expect(failure.reason).toBe("stale");
      }
      const exact = new Uint8Array(2 * 1024 * 1024 - html.length).fill(32);
      const review = yield* reviewDirectSite(
        host,
        request(),
        { ...plan, artifactDigest: bundleDigest(html, exact) },
        { "index.html": upload["index.html"], "styles.css": new Blob([exact]) },
      );
      expect(review.next).toBe("review-plan");
    }),
  ));

test("recheck the report window and signed session at the end of the last read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const start = yield* Clock.currentTimeMillis;
      for (const [elapsed, expiry, expected, delayRead] of [
        [59_999, 3600, "healthy", 3],
        [60_000, 3600, "unknown", 2],
        [60_000, 3600, "stale", 3],
        [30_000, 30, "denied", 3],
      ] as const) {
        const jwt = yield* Effect.promise(() =>
          sign("owner", {
            iat: Math.floor(start / 1000),
            exp: Math.floor(start / 1000) + expiry,
          }),
        );
        const { host, site, state } = yield* setup();
        const reporter = yield* authorize(
          yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
            access,
          ),
          request(yield* Effect.promise(() => sign("check"))),
        );
        const registration = directRegistration(
          yield* Schema.decodeEffect(DirectSiteBinding)(binding),
        );
        yield* Effect.gen(function* () {
          yield* TestClock.setTime(start);
          const observer = observation(
            site.store,
            reporter,
            () => Effect.succeed(state),
            registration,
          );
          const before = yield* observer.get({});
          yield* observer.report(
            yield* Schema.decodeEffect(ObservationInput)({
              target: before.target,
              current: live,
              generation: 3,
              measuredAt: start,
              result: { kind: "served", digest: live },
            }),
          );
          const legacy = yield* observation(site.store, reporter, () =>
            Effect.succeed(state),
          ).get({});
          expect(legacy.status).toBe("unknown");
          expect(legacy.target).not.toBe(before.target);
          let reads = 0;
          const slow = () =>
            Effect.gen(function* () {
              if (++reads === delayRead) yield* TestClock.adjust(elapsed);
              return yield* site.state();
            });
          const result = yield* Effect.result(
            reviewDirectSite(
              { ...host, current: () => [{ ...site, state: slow }] },
              request(jwt),
              plan,
              upload,
            ),
          );
          expect(reads).toBe(3);
          expect(
            result._tag === "Failure"
              ? result.failure.reason
              : result.success.serving.status,
          ).toBe(expected);
        }).pipe(Effect.provide(TestClock.layer()));
      }
    }),
  ));
