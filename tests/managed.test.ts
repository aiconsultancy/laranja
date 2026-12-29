import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import {
  type DetectedPlan,
  ManagedCatalog,
  ManagedChoices,
  ManagedRecipe,
  planManaged,
} from "../src/preview-plan/index.ts";

type Catalog = typeof ManagedCatalog.Type;
type Check = Catalog["test"]["approved"][number];
type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"ManagedRunnerImage", Catalog["images"][number]>,
  Has<"ManagedHealthySeconds", Catalog["healthySeconds"]>,
  Has<"ManagedCommandId", Check["command"]>,
  Has<"ManagedReportPath", NonNullable<Check["report"]>>,
];

const target = { root: "apps/site", head: "a".repeat(40) };
const setup = {
  framework: "vite",
  manager: "bun",
  build: "build",
  test: "test",
  defaultOutput: "dist",
  review: [],
} as const;
const service = {
  root: target.root,
  kind: "package",
  action: "preview",
  reason: null,
  setup,
} as const;
const detection = {
  advisory: true,
  head: target.head,
  base: null,
  unmatched: 0,
  services: [service],
} satisfies typeof DetectedPlan.Encoded;
const runner = "registry.example.org/team/web@sha256:";
const image = runner + "a".repeat(64);
const alternate = runner + "b".repeat(64);
const unit = { command: "unit", report: null };
const coverage = { command: "coverage", report: "reports/unit.xml" };
const smoke = { command: "smoke", report: "smoke.trx" };
const browser = { command: "browser", report: "playwright-report/index.html" };
const catalog = {
  ...target,
  manager: "bun",
  confirmedOutput: "dist",
  images: [image, alternate],
  test: { required: true, approved: [unit, coverage] },
  previewSmoke: { required: true, approved: [smoke, browser] },
  healthySeconds: 30,
} satisfies typeof ManagedCatalog.Encoded;
const choices = {
  ...target,
  image: alternate,
  test: coverage,
  previewSmoke: browser,
  healthySeconds: 120,
} satisfies typeof ManagedChoices.Encoded;

test("no file and explicit overrides keep the same locked sequence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect(
        yield* Schema.encodeEffect(ManagedCatalog)(
          yield* Schema.decodeEffect(ManagedCatalog)(catalog),
        ),
      ).toEqual(catalog);
      expect(
        yield* Schema.encodeEffect(ManagedChoices)(
          yield* Schema.decodeEffect(ManagedChoices)(choices),
        ),
      ).toEqual(choices);
      for (const selection of [undefined, choices]) {
        const result = yield* planManaged(detection, catalog, selection);
        expect(yield* Schema.encodeEffect(ManagedRecipe)(result)).toEqual({
          ...target,
          advisory: true,
          status: "planned",
          manager: "bun",
          image: selection?.image ?? image,
          steps: [
            {
              step: "test",
              check: {
                status: "planned",
                required: true,
                ...(selection?.test ?? unit),
              },
            },
            { step: "build", script: "build", output: "dist" },
            "isolated-preview",
            {
              step: "preview-smoke",
              check: {
                status: "planned",
                required: true,
                ...(selection?.previewSmoke ?? smoke),
              },
            },
            "independent-approval",
            "identity",
            "integrity",
            "migration-safety",
            {
              step: "readiness",
              healthySeconds: selection?.healthySeconds ?? 30,
            },
            "switch-traffic",
            "verify-live",
          ],
        });
        expect(
          yield* Schema.decodeEffect(ManagedRecipe)(
            yield* Schema.encodeEffect(ManagedRecipe)(result),
          ),
        ).toEqual(result);
      }
    }),
  ));

test("missing required inputs hold the plan while optional checks can be skipped explicitly", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const noTest = { ...setup, test: null, review: ["test-script"] };
      const plan = { ...detection, services: [{ ...service, setup: noTest }] };
      const empty = { required: true, approved: [] };
      const held = yield* planManaged(plan, {
        ...catalog,
        images: [],
        previewSmoke: empty,
      });
      expect(yield* Schema.encodeEffect(ManagedRecipe)(held)).toEqual({
        ...target,
        advisory: true,
        status: "review",
        reasons: ["test-script", "runner-image", "test", "preview-smoke"],
      });
      expect(
        yield* Schema.decodeEffect(ManagedRecipe)(
          yield* Schema.encodeEffect(ManagedRecipe)(held),
        ),
      ).toEqual(held);
      const optional = { required: false, approved: [] };
      const policy = { ...catalog, test: optional, previewSmoke: optional };
      const skipped = yield* planManaged(plan, policy);
      expect(skipped.status).toBe("planned");
      if (skipped.status === "planned") {
        for (const check of [skipped.steps[0].check, skipped.steps[3].check])
          expect(check).toEqual({
            status: "skipped",
            required: false,
            reason: "optional-unconfigured",
          });
      }
      const available = yield* planManaged(
        plan,
        {
          ...catalog,
          test: { required: false, approved: [unit] },
          previewSmoke: { required: false, approved: [smoke] },
        },
        { ...target, healthySeconds: 30 },
      );
      expect(available.status).toBe("planned");
      if (available.status === "planned") {
        expect(available.steps[0].check).toEqual({
          status: "skipped",
          required: false,
          reason: "optional-unselected",
        });
        expect(available.steps[3].check).toMatchObject({
          status: "planned",
          required: false,
          ...smoke,
        });
      }
      expect(yield* planManaged(plan, catalog, choices)).toMatchObject({
        status: "planned",
      });
      expect(yield* planManaged(detection, policy)).toMatchObject({
        status: "review",
        reasons: ["test"],
      });
    }),
  ));

test("discovery cannot hide missing setup, waive tests on unchanged rows or reinterpret changed roots", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const row of [
        { ...service, action: "review" },
        { ...service, kind: "worker" },
        { ...service, kind: "static" },
        ...[
          { framework: null },
          { build: null },
          { defaultOutput: null },
          { manager: "pnpm" },
          { review: ["package-limit"] },
        ].map((patch) => ({ ...service, setup: { ...setup, ...patch } })),
      ]) {
        const result = yield* planManaged(
          { ...detection, services: [row] },
          catalog,
          choices,
        );
        expect(result.status).toBe("review");
        expect(result).not.toHaveProperty("steps");
      }
      for (const reason of [
        "package-limit",
        "package-unreadable",
        "package-invalid",
      ]) {
        const uninspected = {
          ...setup,
          manager: null,
          build: null,
          test: null,
          framework: null,
          defaultOutput: null,
          review: [reason],
        };
        expect(
          yield* planManaged(
            { ...detection, services: [{ ...service, setup: uninspected }] },
            catalog,
          ),
        ).toMatchObject({ status: "review", reasons: [reason] });
      }
      const unchanged = {
        ...detection,
        services: [{ ...service, action: "unchanged" }],
      };
      expect(yield* planManaged(unchanged, catalog)).toEqual(
        yield* planManaged(detection, catalog),
      );
      for (const services of [
        [],
        [service, service],
        [{ ...service, root: "." }],
      ]) {
        expect(
          (yield* Effect.flip(planManaged({ ...detection, services }, catalog)))
            .phase,
        ).toBe("mismatch");
      }
    }),
  ));

test("reject stale or cross-service selections, weaker readiness and unapproved combinations", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const patch of [
        { head: "c".repeat(40) },
        { root: "apps/other" },
        { healthySeconds: 29 },
        { image: runner + "d".repeat(64) },
        { test: smoke },
        { test: { ...unit, report: coverage.report } },
        { previewSmoke: { ...browser, report: null } },
      ]) {
        expect(
          (yield* Effect.flip(
            planManaged(detection, catalog, { ...choices, ...patch }),
          )).phase,
        ).toBe("mismatch");
      }
      expect(
        (yield* Effect.flip(
          planManaged(detection, { ...catalog, head: "e".repeat(40) }),
        )).phase,
      ).toBe("mismatch");
    }),
  ));

test("refuse malformed policy and overrides without repeating caller-supplied values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const invalid = [
        { test: null },
        { steps: [] },
        { independentApproval: false },
        { required: false },
        { healthySeconds: 0 },
        { healthySeconds: 1.5 },
        { healthySeconds: 3601 },
        { image: "registry.example.org/web:latest" },
        { test: { ...unit, command: "echo private-value" } },
        { test: { ...unit, run: "echo private-value" } },
        ...[
          "../report.xml",
          "a/../report.xml",
          "/tmp/file.xml",
          "c:\\file.xml",
          "file.xml\n",
          "a//b.xml",
        ].map((report) => ({ previewSmoke: { ...smoke, report } })),
      ];
      for (const patch of invalid) {
        const error = yield* Effect.flip(
          planManaged(detection, catalog, { ...choices, ...patch }),
        );
        expect(error.phase).toBe("arguments");
        expect(error.message).not.toContain("private-value");
      }
      for (const bad of [
        "web:latest",
        image + "0",
        "evil@" + image,
        "registry.example.org/../web@sha256:" + "a".repeat(64),
      ])
        expect(
          (yield* Effect.flip(
            planManaged(detection, { ...catalog, images: [image, bad] }),
          )).phase,
        ).toBe("arguments");
      expect(
        (yield* Effect.flip(planManaged({ ...detection, catalog }, catalog)))
          .phase,
      ).toBe("arguments");
    }),
  ));
