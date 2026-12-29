import { expect, test } from "bun:test";
import { deepStrictEqual } from "node:assert";

import { type Brand, Effect, Schema } from "effect";

import {
  ManagedPreview,
  ManagedPreviewCatalog,
  ManagedPreviewChoices,
  planManagedPreview,
} from "../src/hosts/managed-preview.ts";
import { pin } from "./inputs-fixture.ts";
import { service, setup } from "./managed-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Catalog = typeof ManagedPreviewCatalog.Type;
type Binding = (typeof ManagedPreviewChoices.Type.bindings)[number];
export type Contract = [
  Has<"ManagedPreviewVariable", Binding["variable"]>,
  Has<"ManagedPreviewAlias", Binding["alias"]>,
  Has<"ReleaseOrigin", Catalog["target"]["origin"]>,
  Has<"EnvironmentOperation", Catalog["target"]["operation"]>,
  Has<"ReleaseOrigin", typeof ManagedPreviewChoices.Type.target.origin>,
  Has<
    "EnvironmentOperation",
    typeof ManagedPreviewChoices.Type.target.operation
  >,
  Has<"ManagedInstallationId", Catalog["target"]["installationId"]>,
  Has<"DiagnosticServiceId", Catalog["target"]["serviceId"]>,
];

const preview = {
  operation: "preview-1",
  origin: "https://signup-24.preview.example.org",
} satisfies typeof ManagedPreview.Encoded;
const target = {
  ...preview,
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
    const reserved = yield* Schema.decodeEffect(ManagedPreview)(preview);
    expect(yield* Schema.encodeEffect(ManagedPreview)(reserved)).toEqual(
      preview,
    );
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
    const proposed = yield* planManagedPreview(setup, preview, catalog);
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
      ...preview,
      domain: "ready",
      tls: "ready",
      bindings: [
        { variable, source: "default", status: "selected", alias: first },
      ],
    });
    deepStrictEqual(
      yield* planManagedPreview(setup, preview, catalog, overrides),
      {
        ...proposed,
        bindings: [{ ...choice, source: "override", status: "selected" }],
      },
    );
    expect(
      yield* planManagedPreview(setup, preview, { ...catalog, bindings: [] }),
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
      const proposed = yield* planManagedPreview(setup, preview, {
        ...catalog,
        bindings: [{ ...binding, defaultAlias: alias }],
      });
      expect(proposed.status).toBe("review");
      deepStrictEqual(proposed.bindings, [expected]);
      const corrected = yield* planManagedPreview(
        setup,
        preview,
        {
          ...catalog,
          bindings: [{ ...binding, defaultAlias: alias }],
        },
        overrides,
      );
      expect(corrected.status).toBe("planned");
      deepStrictEqual(corrected.bindings, [
        { ...choice, source: "override", status: "selected" },
      ]);
      if (alias) {
        const requested = yield* planManagedPreview(setup, preview, catalog, {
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
      preview,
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
          yield* planManagedPreview(
            setup,
            preview,
            { ...catalog, ...patch },
            overrides,
          ),
        ).toMatchObject({ status: "review", ...patch });
      }
    }
    const held = { ...setup, catalog: { ...setup.catalog, images: [] } };
    expect(
      yield* planManagedPreview(held, preview, catalog, overrides),
    ).toMatchObject({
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
        { changeId: "C-25" },
        { version: 2 },
        { generation: 2 },
        { contributor: "other" },
        { base: "e".repeat(40) },
        { proposalDigest: "e".repeat(64) },
        { candidateId: "other" },
        { revision: "c".repeat(40) },
        { source: null },
        { source: { ...pin.source, provider: "github" } },
        { source: { ...pin.source, repositoryId: "other" } },
        { source: { ...pin.source, connectionId: "other" } },
        { source: { ...pin.source, ref: "refs/heads/other" } },
        {
          source: {
            ...pin.source,
            scope: { ...pin.scope, projectId: "other" },
          },
        },
        {
          source: {
            ...pin.source,
            scope: { ...pin.scope, organizationId: "other" },
          },
        },
        { specification: "different" },
        { root: "other" },
      ].map((patch) => ({ ...target, pin: { ...pin, ...patch } })),
    ]) {
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, preview, { ...catalog, target: stale }),
        )).phase,
      ).toBe("mismatch");
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, preview, catalog, {
            ...overrides,
            target: stale,
          }),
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
        (yield* Effect.flip(planManagedPreview(current, preview, catalog)))
          .phase,
      ).toBe("mismatch");
  }).pipe(Effect.runPromise));

test("no branch URL, raw secret, Vite variable, ambiguous or unknown binding can enter advice", () =>
  Effect.gen(function* () {
    const value = "synthetic-private-value";
    const vault = "https://vault.example.org/path";
    const branch = "https://other.example.org";
    const invalid = "http://preview.example.org";
    const path = "https://preview.example.org/path";
    const redacted = (
      error: Effect.Error<ReturnType<typeof planManagedPreview>>,
      phase: "evidence" | "arguments",
      rejected: string,
    ) => {
      deepStrictEqual(Object.keys(error).sort(), ["_tag", "phase"]);
      expect(error.phase).toBe(phase);
      expect(String(error)).not.toContain(rejected);
    };
    for (const [reservation, rejected] of [
      [{ ...preview, operation: "new/branch" }, "new/branch"],
      [{ ...preview, origin: invalid }, invalid],
      [{ ...preview, value }, value],
    ] as const)
      redacted(
        yield* Effect.flip(planManagedPreview(setup, reservation, catalog)),
        "evidence",
        rejected,
      );
    for (const [patch, rejected] of [
      [{ target: { ...target, environment: "production" } }, "production"],
      [{ target: { ...target, origin: invalid } }, invalid],
      [{ target: { ...target, origin: path } }, path],
      [{ target: { ...target, operation: "new/branch" } }, "new/branch"],
      [
        { bindings: [{ ...binding, variable: "VITE_SESSION_KEY" }] },
        "VITE_SESSION_KEY",
      ],
      [
        {
          bindings: [
            {
              ...binding,
              allowed: [...binding.allowed, { alias: first, enabled: false }],
            },
          ],
        },
        first,
      ],
      [
        {
          bindings: [
            { ...binding, allowed: [{ alias: value, enabled: true }] },
          ],
        },
        value,
      ],
      [{ bindings: [{ ...binding, value }] }, value],
      [{ bindings: Array.from({ length: 33 }, () => binding) }, variable],
    ] as const)
      redacted(
        yield* Effect.flip(
          planManagedPreview(setup, preview, { ...catalog, ...patch }),
        ),
        "evidence",
        rejected,
      );
    for (const [patch, rejected] of [
      [{ target: { ...target, environment: "production" } }, "production"],
      [{ origin: branch }, branch],
      [{ bindings: [{ ...choice, value }] }, value],
      [{ bindings: [{ variable, alias: value }] }, value],
      [{ bindings: [{ variable, alias: vault }] }, vault],
    ] as const)
      redacted(
        yield* Effect.flip(
          planManagedPreview(setup, preview, catalog, {
            ...overrides,
            ...patch,
          }),
        ),
        "arguments",
        rejected,
      );
    expect(
      (yield* Effect.flip(
        planManagedPreview(setup, preview, {
          ...catalog,
          bindings: [binding, binding],
        }),
      )).phase,
    ).toBe("mismatch");
    for (const bindings of [
      [choice, choice],
      [{ ...choice, variable: "OTHER" }],
    ])
      expect(
        (yield* Effect.flip(
          planManagedPreview(setup, preview, catalog, { target, bindings }),
        )).phase,
      ).toBe("mismatch");
  }).pipe(Effect.runPromise));

test("same candidate cannot carry a previous override to a replacement preview", () =>
  Effect.gen(function* () {
    const operation = "preview-2";
    const origin = "https://new.preview.example.org";
    for (const change of [{ operation }, { origin }, { operation, origin }]) {
      const current = { ...preview, ...change };
      const next = { ...target, ...change };
      const replacement = { ...catalog, target: next };
      for (const attempted of [
        planManagedPreview(setup, current, catalog),
        planManagedPreview(setup, current, catalog, overrides),
        planManagedPreview(setup, current, replacement, overrides),
      ])
        expect((yield* Effect.flip(attempted)).phase).toBe("mismatch");
    }
    const current = { operation, origin };
    const next = { ...target, ...current };
    const planned = yield* planManagedPreview(
      setup,
      current,
      { ...catalog, target: next },
      { ...overrides, target: next },
    );
    expect(planned).toMatchObject({
      status: "planned",
      ...current,
      bindings: [{ ...choice, source: "override" }],
    });
  }).pipe(Effect.runPromise));

test("a replacement preview may only use recipe choices made for its own reservation", () =>
  Effect.gen(function* () {
    const current = {
      ...setup,
      discovery: {
        ...setup.discovery,
        services: [{ ...service, setup: { ...service.setup, test: null } }],
      },
    };
    const recipe = {
      head: pin.revision,
      root: pin.root,
      test: setup.catalog.test.approved[0],
    };
    const next = { ...preview, operation: "preview-2" };
    const replacement = { ...catalog, target: { ...target, ...next } };
    expect((yield* planManagedPreview(current, next, replacement)).status).toBe(
      "review",
    );
    expect(
      (yield* Effect.result(
        planManagedPreview({ ...current, choices: recipe }, next, replacement),
      ))._tag,
    ).toBe("Failure");
    const chosen = { ...overrides, recipe };
    expect(
      (yield* planManagedPreview(current, preview, catalog, chosen)).status,
    ).toBe("planned");
    expect(
      (yield* Effect.flip(
        planManagedPreview(current, next, replacement, chosen),
      )).phase,
    ).toBe("mismatch");
    expect(
      (yield* planManagedPreview(current, next, replacement, {
        ...chosen,
        target: replacement.target,
      })).status,
    ).toBe("planned");
  }).pipe(Effect.runPromise));
