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
export const setup = Effect.fnUntraced(function* (
  identity: {
    issuer: string;
    verify: typeof authorize;
    token: string;
    runner?: string;
  } = {
    issuer: policy.issuer,
    verify: authorize,
    token: owner,
  },
) {
  const { env, values } = fixture();
  const binding = {
    ...destination,
    revision: 1,
    policy: {
      ...policy,
      issuer: identity.issuer,
      changeScope,
      ...(identity.runner ? { runner: identity.runner } : {}),
    },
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
  const directory = { current: () => [site], verify: identity.verify };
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
  const view = yield* reviewDirectSite(
    directory,
    request(identity.token),
    input,
    upload,
  );
  const archive = yield* archiveDirectSite(
    directory,
    request(identity.token),
    view,
    upload,
  );
  const now = yield* Clock.currentTimeMillis;
  const reviewer = "user:check";
  const rules = {
    scope,
    policy: binding.policy,
    observer: "service:observer.access",
    revoked: [],
    delegations: [],
    expiries: [
      reviewer,
      view.principal,
      ...(identity.runner ? [identity.runner, "service:observer.access"] : []),
    ].map((principal) => ({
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
    token = identity.token,
    operation: unknown = "ship",
  ) =>
    directReservation(
      { store: env.STORE, scope, current, verify: identity.verify },
      request(token),
      operation,
    );
  return { run, values, registration, input, now, store: env.STORE };
});
