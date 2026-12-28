import { Effect, Layer } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import {
  type InstallationPlan,
  type InstallationEvidence,
  InstallationReader,
  type InstallationTarget,
} from "../src/hosts/installation.ts";
const target: typeof InstallationTarget.Encoded = {
  account: "a".repeat(32),
  host: "deploy.example.org",
  owner: "owner@example.org",
  version: "v1.2.3",
};
const pin = { version: target.version, cliDigest: "b".repeat(64) };
const zone = {
  account: target.account,
  id: "c".repeat(32),
  name: "example.org",
  active: true,
  authoritativeForHost: true,
} as const;
const provider = "example-idp";
export const policyDigest = (id: string) =>
  hash("allow verified human via " + id);
const access = {
  account: target.account,
  owner: target.owner,
  issuer: "https://test.cloudflareaccess.com",
  ownerPrincipal: "user:owner",
  intendedPolicyDigest: policyDigest(provider),
  eligible: true,
} as const;
const resources = {
  hostnameBinding: null,
  ingress: null,
  stores: null,
  coordinator: null,
  workflows: null,
  gateway: null,
  project: null,
};
const empty: typeof InstallationEvidence.Encoded = {
  host: target.host,
  zone,
  access,
  permissionsConfirmed: true,
  journal: null,
  resources,
};
function inventory(plan: typeof InstallationPlan.Type) {
  return {
    hostnameBinding: plan,
    ingress: {
      plan,
      state: "complete",
      policyDigest: access.intendedPolicyDigest,
      application: {
        host: target.host,
        issuer: access.issuer,
        provider,
        audience: "a".repeat(64),
      },
    },
    stores: plan,
    coordinator: plan,
    workflows: plan,
    gateway: {
      plan,
      state: "serving",
      allRoutesProtected: true,
      alternateUrlsDenied: true,
    },
    project: plan,
  } as const;
}
const reader = (evidence: unknown, release = pin) =>
  Layer.succeed(
    InstallationReader,
    InstallationReader.of({
      pin: release,
      read: () => Effect.succeed(evidence),
    }),
  );
export { target, pin, zone, access, resources, empty, inventory, reader };
