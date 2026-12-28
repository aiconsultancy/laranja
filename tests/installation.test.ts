import { expect, test } from "bun:test";

import { type Brand, Effect, Layer, Schema } from "effect";

import {
  confirmInstallation,
  inspectInstallation,
  InstallationError,
  InstallationEvidence,
  InstallationInspection,
  InstallationReader,
  InstallationTarget,
} from "../src/hosts/installation.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Inspection = typeof InstallationInspection.Type;
type Evidence = typeof InstallationEvidence.Type;
export type InstallationContract = [
  Has<"CloudflareAccountId", Inspection["account"]>,
  Has<"InstallationHost", Inspection["host"]>,
  Has<"InstallationOwner", Inspection["owner"]>,
  Has<"InstallationVersion", Inspection["version"]>,
  Has<"InstallationPlan", Exclude<Inspection, { state: "installed" }>["plan"]>,
  Has<"ZoneId", Evidence["zone"]["id"]>,
  Has<"InstallationZone", Evidence["zone"]["name"]>,
  Has<"AccessIssuer", Evidence["access"]["issuer"]>,
  Has<"PrincipalId", Evidence["access"]["ownerPrincipal"]>,
  Has<"InstallationAccessDigest", Evidence["access"]["intendedPolicyDigest"]>,
];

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
const access = {
  account: target.account,
  owner: target.owner,
  issuer: "https://example.cloudflareaccess.com",
  ownerPrincipal: "user:owner-1",
  intendedPolicyDigest: "d".repeat(64),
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
function inventory(plan: NonNullable<Evidence["journal"]>["plan"]) {
  return {
    hostnameBinding: plan,
    ingress: {
      plan,
      state: "complete",
      policyDigest: access.intendedPolicyDigest,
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
const inspect = (evidence: unknown) =>
  inspectInstallation(target).pipe(Effect.provide(reader(evidence)));
const encode = Schema.encodeEffect(InstallationInspection);

test("new, interrupted and completed inspections match the launcher contract", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* inspectInstallation(target).pipe(
        Effect.provideService(InstallationReader, {
          pin,
          read: (request) => {
            expect(request).toMatchObject(target);
            return Effect.succeed(empty);
          },
        }),
      );
      expect(first.state).toBe("new");
      if (first.state !== "new") return;
      const { plan } = first;
      expect(plan).toMatch(/^[a-f0-9]{64}$/);
      expect(yield* encode(first)).toEqual({ ...target, state: "new", plan });
      const partial = {
        ...empty,
        journal: { phase: "reserved", plan },
        resources: { ...resources, ingress: { plan, state: "partial" } },
      };
      const resumed = yield* confirmInstallation(target, plan).pipe(
        Effect.provide(reader(partial)),
      );
      expect(yield* encode(resumed)).toEqual({
        ...target,
        state: "partial",
        plan,
      });
      const complete: typeof InstallationEvidence.Encoded = {
        ...empty,
        journal: { phase: "complete", plan },
        resources: inventory(plan),
      };
      for (const progress of [resources, complete.resources]) {
        expect(
          (yield* inspect({ ...partial, resources: progress })).state,
        ).toBe("partial");
      }
      for (const missing of Object.keys(complete.resources)) {
        const incomplete = {
          ...complete,
          resources: { ...complete.resources, [missing]: null },
        };
        expect((yield* Effect.flip(inspect(incomplete))).reason).toBe(
          "conflict",
        );
      }
      const reassigned = {
        ...complete,
        access: { ...access, ownerPrincipal: "user:owner-2" },
      };
      expect((yield* Effect.flip(inspect(reassigned))).reason).toBe("conflict");
      const installed = yield* inspect(complete);
      expect(yield* encode(installed)).toEqual({
        ...target,
        state: "installed",
      });
      expect(
        (yield* Effect.flip(
          confirmInstallation(target, plan).pipe(
            Effect.provide(reader(complete)),
          ),
        )).reason,
      ).toBe("changed");
      for (const result of [first, resumed, installed]) {
        const encoded = yield* encode(result);
        expect(
          yield* Schema.decodeEffect(InstallationInspection)(encoded),
        ).toEqual(result);
      }
      const saved = yield* Schema.decodeEffect(InstallationEvidence)(complete);
      expect(yield* Schema.encodeEffect(InstallationEvidence)(saved)).toEqual(
        complete,
      );
    }),
  ));

test("rejects malformed or extra target fields and mismatched releases before inspection", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const noRead = (release = pin) =>
        Effect.provideService(InstallationReader, {
          pin: release,
          read: () => Effect.die("unexpected read"),
        });
      for (const bad of [
        { account: "invalid" },
        { host: "https://deploy.example.org" },
        { host: "-x.example.org" },
        { owner: "Owner@example.org" },
        { owner: "owner@a.example.org@example.org" },
        { owner: "a".repeat(65) + "@example.org" },
        { owner: "a..b@example.org" },
        { version: "latest" },
        { plan: "unexpected" },
      ])
        expect(
          (yield* Effect.flip(
            inspectInstallation({ ...target, ...bad }).pipe(noRead()),
          )).reason,
        ).toBe("target");
      for (const release of [
        { ...pin, version: "v1.2.4" },
        { ...pin, cliDigest: "bad" },
      ])
        expect(
          (yield* Effect.flip(
            inspectInstallation(target).pipe(noRead(release)),
          )).reason,
        ).toBe("release");
    }),
  ));

test("an unavailable or ambiguous inventory cannot establish absence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const unavailable = yield* Effect.flip(
        inspectInstallation(target).pipe(
          Effect.provideService(InstallationReader, {
            pin,
            read: () =>
              Effect.fail(InstallationError.make({ reason: "conflict" })),
          }),
        ),
      );
      expect(unavailable.reason).toBe("conflict");
      for (const bad of [
        { permissionsConfirmed: false },
        { zone: { ...zone, authoritativeForHost: undefined } },
        { zone: { ...zone, authoritativeForHost: false } },
        { resources: { ...resources, hostnameBinding: undefined } },
        { zone: { ...zone, active: false } },
        { zone: { ...zone, id: "invalid" } },
        { zone: { ...zone, name: "-bad.org" } },
        { access: { ...access, eligible: false } },
        { access: { ...access, intendedPolicyDigest: "invalid" } },
        { access: { ...access, ownerPrincipal: "service:agent.access" } },
        { access: { ...access, ownerPrincipal: undefined } },
        { resources: { ...resources, project: undefined } },
        { resources: { ...resources, stores: "foreign" } },
        { journal: { phase: "unknown" } },
        { extra: "synthetic-secret" },
      ]) {
        const error = yield* Effect.flip(inspect({ ...empty, ...bad }));
        expect(error.reason).toBe("evidence");
        expect(String(error)).not.toContain("synthetic-secret");
      }
    }),
  ));

test("refuses cross-target, foreign, unprotected and incomplete installations", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* inspect(empty);
      expect(first.state).toBe("new");
      if (first.state !== "new") return;
      const { plan } = first;
      const foreign = "e".repeat(64);
      const journal = { phase: "reserved", plan };
      for (const bad of [
        { host: "other.example.org" },
        { zone: { ...zone, account: "b".repeat(32) } },
        { zone: { ...zone, name: "ample.org" } },
        { access: { ...access, account: "b".repeat(32) } },
        { access: { ...access, owner: "other@example.org" } },
        { resources: { ...resources, ingress: inventory(plan).ingress } },
        { journal: { ...journal, plan: foreign } },
        { journal, resources: { ...resources, stores: foreign } },
        { resources: { ...resources, hostnameBinding: plan } },
        { resources: { ...resources, hostnameBinding: foreign } },
        { journal, resources: { ...resources, hostnameBinding: foreign } },
        { journal, resources: { ...inventory(plan), hostnameBinding: null } },
        {
          journal,
          resources: {
            ...inventory(plan),
            gateway: { ...inventory(plan).gateway, plan: foreign },
          },
        },
        { journal, access: { ...access, ownerPrincipal: "user:owner-2" } },
        { journal: { phase: "complete", plan } },
      ])
        expect((yield* Effect.flip(inspect({ ...empty, ...bad }))).reason).toBe(
          "conflict",
        );
    }),
  ));

test("staged gateways have no routes and serving gateways need complete protected ingress", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* inspect(empty);
      expect(first.state).toBe("new");
      if (first.state !== "new") return;
      const { plan } = first;
      const full = inventory(plan);
      const staged = {
        plan,
        state: "staged",
        noServingRoutes: true,
        alternateUrlsDenied: true,
      };
      const pending = { plan, state: "partial" };
      const reserved = { ...empty, journal: { phase: "reserved", plan } };
      for (const ingress of [null, pending, full.ingress]) {
        const current = yield* inspect({
          ...reserved,
          resources: { ...resources, ingress, gateway: staged },
        });
        expect(current.state).toBe("partial");
      }
      expect(
        (yield* inspect({
          ...reserved,
          resources: { ...full, gateway: staged },
        })).state,
      ).toBe("partial");
      const completed = { ...empty, journal: { phase: "complete", plan } };
      expect(
        (yield* Effect.flip(
          inspect({ ...completed, resources: { ...full, gateway: staged } }),
        )).reason,
      ).toBe("conflict");
      for (const base of [reserved, completed]) {
        for (const ingress of [
          null,
          pending,
          { ...full.ingress, plan: "f".repeat(64) },
          { ...full.ingress, policyDigest: "e".repeat(64) },
        ]) {
          const invalid = { ...base, resources: { ...full, ingress } };
          expect((yield* Effect.flip(inspect(invalid))).reason).toBe(
            "conflict",
          );
        }
        for (const gateway of [
          { ...staged, noServingRoutes: false },
          { ...staged, alternateUrlsDenied: false },
          { ...full.gateway, allRoutesProtected: false },
          { ...full.gateway, alternateUrlsDenied: false },
          { ...full.gateway, alternateUrlsDenied: undefined },
        ]) {
          const invalid = { ...base, resources: { ...full, gateway } };
          expect((yield* Effect.flip(inspect(invalid))).reason).toBe(
            "evidence",
          );
        }
      }
    }),
  ));

test("confirmation rechecks each immutable input and rejects stale plans", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const first = yield* inspect(empty);
      expect(first.state).toBe("new");
      if (first.state !== "new") return;
      const owner = "another@example.org";
      const host = "other.example.org";
      const account = "f".repeat(32);
      const version = "v1.2.4";
      for (const [request, evidence, release] of [
        [
          { ...target, account },
          {
            ...empty,
            zone: { ...zone, account },
            access: { ...access, account },
          },
          pin,
        ],
        [{ ...target, host }, { ...empty, host }, pin],
        [{ ...target, owner }, { ...empty, access: { ...access, owner } }, pin],
        [{ ...target, version }, empty, { ...pin, version }],
        [target, empty, { ...pin, cliDigest: "e".repeat(64) }],
        [
          target,
          { ...empty, access: { ...access, ownerPrincipal: "user:owner-2" } },
          pin,
        ],
        [target, { ...empty, zone: { ...zone, id: account } }, pin],
        [target, { ...empty, zone: { ...zone, name: target.host } }, pin],
        [
          target,
          {
            ...empty,
            access: { ...access, issuer: "https://other.cloudflareaccess.com" },
          },
          pin,
        ],
        [
          target,
          {
            ...empty,
            access: { ...access, intendedPolicyDigest: "f".repeat(64) },
          },
          pin,
        ],
      ] as const) {
        expect(
          (yield* Effect.flip(
            confirmInstallation(request, first.plan).pipe(
              Effect.provide(reader(evidence, release)),
            ),
          )).reason,
        ).toBe("changed");
      }
      expect(
        (yield* Effect.flip(
          confirmInstallation(target, "not-a-plan").pipe(
            Effect.provide(reader(empty)),
          ),
        )).reason,
      ).toBe("changed");
    }),
  ));
