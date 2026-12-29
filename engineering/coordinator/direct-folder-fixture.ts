import { Clock, Effect } from "effect";

import {
  archiveDirectSite,
  reviewDirectSite,
} from "../../src/hosts/direct-site.ts";
import { bundleDigest } from "../../src/hosts/import-site.ts";
import { initialState } from "../../src/release/index.ts";
import { authorize, fixture, owner, policy } from "../../tests/site-fixture.ts";
import { directReservation, DirectRegistration } from "./direct-reservation.ts";
import { Scope } from "./environment.ts";

export const scope = Scope.make("studio/shop/production");
const changeScope = { organizationId: "studio", projectId: "shop" };
export const destination = {
  ...changeScope,
  serviceId: "site",
  origin: "https://site.example.org",
  environment: "production",
} as const;
export const request = (token = owner) =>
  new Request(destination.origin, {
    method: "POST",
    headers: { "Cf-Access-Jwt-Assertion": token },
  });
export const setup = Effect.fnUntraced(function* () {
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
