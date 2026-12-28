import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import {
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
  Has<"ArtifactDigest", Input["artifactDigest"]>,
  Has<"OrganizationId", Input["organizationId"]>,
  Has<"ProjectId", Input["projectId"]>,
  Has<"ReleaseOrigin", Input["origin"]>,
  Has<"DiagnosticServiceId", Input["serviceId"]>,
  Has<"ReleaseGeneration", Input["generation"]>,
  Has<"PrincipalId", typeof DirectSiteView.Type.principal>,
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
  policy: access,
  testsRequired: false,
  lockedTestsRequired: false,
};
const request = (jwt = owner, url: string = destination.origin) =>
  new Request(url, { headers: { "Cf-Access-Jwt-Assertion": jwt } });
const bytes = (text: string) => new TextEncoder().encode(text);
const html = bytes("<h1>Welcome</h1>");
const css = bytes("body{color:navy}");
const upload = { "index.html": html, "styles.css": css };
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
  const host = {
    current: () => binding,
    verify: authorize,
    store: env.STORE,
    state: () => Effect.succeed(state),
  };
  return { host, values };
});
test("a healthy production route and an untested folder are separate facts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { host, values } = yield* setup();
      const actor = yield* authorize(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          access,
        ),
        request(yield* Effect.promise(() => sign("check"))),
      );
      const observer = observation(host.store, actor, host.state);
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
      for (const [testsRequired, lockedTestsRequired] of [
        [false, false],
        [false, true],
        [true, false],
        [true, true],
      ] as const) {
        const current = () => ({
          ...binding,
          testsRequired,
          lockedTestsRequired,
        });
        const view = yield* reviewDirectSite(
          { ...host, current },
          request(),
          plan,
          upload,
        );
        expect(view.tests).toBe("Not run");
        expect(view.serving.current).toBe(live);
        expect(view.serving.status).toBe("healthy");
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
      const { host, values } = yield* setup();
      const view = yield* reviewDirectSite(
        { ...host, state: () => Effect.succeed(initialState) },
        request(),
        { ...plan, generation: 0, artifactDigest: bundleDigest(html, null) },
        { "index.html": html },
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
      const { host, values } = yield* setup();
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
        const current = () =>
          reads++ === 0 ? binding : { ...binding, ...update };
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
        { "index.html": bytes("") },
        { "index.html": bytes("version https://git-lfs.github.com/spec/v1") },
        { "index.html": new Uint8Array([0xff]) },
        { "index.html": new Uint8Array([0]) },
        { "index.html": html, "styles.css": new Uint8Array(2 * 1024 * 1024) },
        { "index.html": html },
        { ...upload, "styles.css": bytes("other") },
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
      const read = (name: string) =>
        Effect.promise(() =>
          Bun.file(
            new URL("../examples/welcome/" + name, import.meta.url),
          ).bytes(),
        );
      const page = yield* read("index.html");
      const style = yield* read("styles.css");
      const artifactDigest = bundleDigest(page, style);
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
            { "index.html": page },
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
