import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { type Brand, Effect, Schema } from "effect";

import {
  ManagedPreviewCatalog,
  ManagedPreviewChoices,
  planManagedPreview,
} from "../src/hosts/managed-preview.ts";
import { pin } from "./inputs-fixture.ts";
import { setup } from "./managed-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Catalog = typeof ManagedPreviewCatalog.Type;
type Binding = (typeof ManagedPreviewChoices.Type.bindings)[number];
export type Contract = [
  Has<"ManagedPreviewVariable", Binding["variable"]>,
  Has<"ManagedPreviewAlias", Binding["alias"]>,
  Has<"ReleaseOrigin", Catalog["origin"]>,
  Has<"ManagedInstallationId", Catalog["target"]["installationId"]>,
  Has<"DiagnosticServiceId", Catalog["target"]["serviceId"]>,
];

const target = {
  installationId: setup.installationId,
  serviceId: setup.serviceId,
  environment: "preview",
  pin,
} as const;
const first = "ref-" + "1".repeat(32);
const second = "ref-" + "2".repeat(32);
const disabled = "ref-" + "3".repeat(32);
const variable = "SESSION_KEY";
const binding = {
  variable,
  defaultAlias: first,
  allowed: [
    { alias: first, enabled: true },
    { alias: second, enabled: true },
    { alias: disabled, enabled: false },
  ],
};
const catalog = {
  target,
  origin: "https://signup-24.preview.example.org",
  domain: "ready",
  tls: "ready",
  bindings: [binding],
} satisfies typeof ManagedPreviewCatalog.Encoded;
const choice = { variable, alias: second };
const overrides = {
  target,
  bindings: [choice],
} satisfies typeof ManagedPreviewChoices.Encoded;

test("the operator suggests a preview origin and a scoped public reference without changing the recipe", () =>
  Effect.gen(function* () {
    const decoded = yield* Schema.decodeEffect(ManagedPreviewCatalog)(catalog);
    expect(yield* Schema.encodeEffect(ManagedPreviewCatalog)(decoded)).toEqual(
      catalog,
    );
    const requested = yield* Schema.decodeEffect(ManagedPreviewChoices)(
      overrides,
    );
    expect(
      yield* Schema.encodeEffect(ManagedPreviewChoices)(requested),
    ).toEqual(overrides);
    const proposed = yield* planManagedPreview(setup, catalog);
    deepStrictEqual(proposed, {
      advisory: true,
      status: "planned",
      installationId: setup.installationId,
      serviceId: setup.serviceId,
      environment: "preview",
      scope: pin.scope,
      changeId: pin.changeId,
      version: pin.version,
      proposalDigest: pin.proposalDigest,
      candidateId: pin.candidateId,
      generation: pin.generation,
      base: pin.base,
      head: pin.revision,
      recipeIssues: [],
      origin: catalog.origin,
      domain: "ready",
      tls: "ready",
      bindings: [
        { variable, source: "default", status: "selected", alias: first },
      ],
    });
    deepStrictEqual(yield* planManagedPreview(setup, catalog, overrides), {
      ...proposed,
      bindings: [{ ...choice, source: "override", status: "selected" }],
    });
    expect(
      yield* planManagedPreview(setup, { ...catalog, bindings: [] }),
    ).toMatchObject({
      status: "planned",
      bindings: [],
    });
  }).pipe(Effect.runPromise));

test("an absent, disabled or unlisted reference holds setup without echoing input or falling back", () =>
  Effect.gen(function* () {
    for (const [alias, status] of [
      [null, "missing"],
      [disabled, "disabled"],
      ["ref-" + "4".repeat(32), "missing"],
    ] as const) {
      const expected = { variable, status, source: "default" };
      const proposed = yield* planManagedPreview(setup, {
        ...catalog,
        bindings: [{ ...binding, defaultAlias: alias }],
      });
      expect(proposed.status).toBe("review");
      deepStrictEqual(proposed.bindings, [expected]);
      if (alias) {
        const requested = yield* planManagedPreview(setup, catalog, {
          target,
          bindings: [{ variable, alias }],
        });
        expect(requested.status).toBe("review");
        deepStrictEqual(requested.bindings, [
          { ...expected, source: "override" },
        ]);
      }
    }
  }).pipe(Effect.runPromise));

test("an allowed alias for a different variable cannot satisfy this binding", () =>
  Effect.gen(function* () {
    const required = {
      variable: "QUEUE_TOKEN",
      defaultAlias: null,
      allowed: [],
    };
    const plan = yield* planManagedPreview(
      setup,
      { ...catalog, bindings: [binding, required] },
      { target, bindings: [{ variable: required.variable, alias: first }] },
    );
    expect(plan.status).toBe("review");
    deepStrictEqual(plan.bindings, [
      { variable, source: "default", status: "selected", alias: first },
      { variable: required.variable, source: "override", status: "missing" },
    ]);
  }).pipe(Effect.runPromise));

test("domain, TLS and recipe blockers survive a valid choice", () =>
  Effect.gen(function* () {
    for (const status of ["unknown", "pending", "failed"]) {
      for (const patch of [{ domain: status }, { tls: status }]) {
        expect(
          yield* planManagedPreview(setup, { ...catalog, ...patch }, overrides),
        ).toMatchObject({ status: "review", ...patch });
      }
    }
    const held = { ...setup, catalog: { ...setup.catalog, images: [] } };
    expect(yield* planManagedPreview(held, catalog, overrides)).toMatchObject({
      status: "review",
      recipeIssues: ["runner-image"],
    });
  }).pipe(Effect.runPromise));

test("the trusted setup, independent catalog and explicit choices must agree on every target field", () =>
  Effect.gen(function* () {
    for (const stale of [
      { ...target, serviceId: "other" },
      { ...target, installationId: "other" },
      ...[
        { scope: { ...pin.scope, projectId: "other" } },
        { scope: { ...pin.scope, organizationId: "other" } },
        { generation: 2 },
        { proposalDigest: "e".repeat(64) },
        { candidateId: "other" },
        { revision: "c".repeat(40) },
        { source: { ...pin.source, repositoryId: "other" } },
        { specification: "different" },
        { root: "other" },
      ].map((patch) => ({ ...target, pin: { ...pin, ...patch } })),
    ]) {
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, { ...catalog, target: stale }),
        )).phase,
      ).toBe("mismatch");
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, catalog, { ...overrides, target: stale }),
        )).phase,
      ).toBe("mismatch");
    }
    for (const current of [
      { ...setup, discovery: { ...setup.discovery, base: null } },
      {
        ...setup,
        registration: {
          ...setup.registration,
          contributions: setup.registration.contributions.slice(1),
        },
      },
      { ...setup, catalog: { ...setup.catalog, head: "c".repeat(40) } },
    ])
      expect(
        (yield* Effect.flip(planManagedPreview(current, catalog))).phase,
      ).toBe("mismatch");
  }).pipe(Effect.runPromise));

test("no branch URL, raw secret, Vite variable, ambiguous or unknown binding can enter advice", () =>
  Effect.gen(function* () {
    const value = "synthetic-private-value";
    for (const patch of [
      { target: { ...target, environment: "production" } },
      { origin: "http://preview.example.org" },
      { origin: "https://preview.example.org/path" },
      { bindings: [{ ...binding, variable: "VITE_SESSION_KEY" }] },
      {
        bindings: [
          {
            ...binding,
            allowed: [...binding.allowed, { alias: first, enabled: false }],
          },
        ],
      },
      {
        bindings: [{ ...binding, allowed: [{ alias: value, enabled: true }] }],
      },
      { bindings: [{ ...binding, value }] },
      { bindings: Array.from({ length: 33 }, () => binding) },
    ])
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, { ...catalog, ...patch }),
        )).phase,
      ).toBe("evidence");
    for (const patch of [
      { target: { ...target, environment: "production" } },
      { origin: "https://other.example.org" },
      { bindings: [{ ...choice, value }] },
      { bindings: [{ variable, alias: value }] },
      { bindings: [{ variable, alias: "https://vault.example.org/path" }] },
    ]) {
      const error = yield* Effect.flip(
        planManagedPreview(setup, catalog, { ...overrides, ...patch }),
      );
      expect(error.phase).toBe("arguments");
      expect(String(error)).not.toContain(value);
    }
    expect(
      (yield* Effect.flip(
        planManagedPreview(setup, { ...catalog, bindings: [binding, binding] }),
      )).phase,
    ).toBe("mismatch");
    for (const bindings of [
      [choice, choice],
      [{ ...choice, variable: "OTHER" }],
    ])
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, catalog, { target, bindings }),
        )).phase,
      ).toBe("mismatch");
  }).pipe(Effect.runPromise));
