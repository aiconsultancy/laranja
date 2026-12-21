// Adapted from AICD Effect AF 1.1.0 (MIT). See tools/oxlint/LICENSE and docs/quality.md.
import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  cpSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const FENCE_PARENT = join(ROOT, "tests", ".effect-fence-tmp");
const APP_SLUG = "laranja";

const OxlintOutputSchema = Schema.Struct({
  number_of_files: Schema.optionalKey(Schema.Number),
  diagnostics: Schema.Array(
    Schema.Struct({
      code: Schema.optionalKey(Schema.String),
      filename: Schema.optionalKey(Schema.String),
      message: Schema.optionalKey(Schema.String),
    }),
  ),
});

const FencePolicySchema = Schema.Struct({
  layers: Schema.Array(Schema.String),
  maxNonBlankLines: Schema.Number,
  softLineLimit: Schema.Number,
  rootAllowed: Schema.Array(Schema.String),
  hostBridges: Schema.Array(Schema.String),
  slices: Schema.Record(
    Schema.String,
    Schema.Struct({
      layer: Schema.String,
      dir: Schema.String,
      required: Schema.Array(Schema.String),
      public: Schema.Array(Schema.String),
      neighbours: Schema.Array(Schema.String),
      retained: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
    }),
  ),
});

interface FixtureFile {
  readonly path: string;
  readonly code: string;
}

interface PlantedCase extends FixtureFile {
  readonly id: string;
  readonly expectRules: readonly string[];
}

// Resolvable base modules in the isolated fence workspace so import/type rules
// inspect real symbols and cross-slice boundaries across two domain slices.
const BASE_FIXTURES: readonly FixtureFile[] = [
  {
    path: "src/widgets/service.ts",
    code: [
      'import { Context, Effect, Layer } from "effect";',
      "export interface WidgetStoreContract {",
      "  readonly count: Effect.Effect<number>;",
      "}",
      `export class WidgetStore extends Context.Service<WidgetStore, WidgetStoreContract>()("${APP_SLUG}/widgets/WidgetStore") {`,
      "  static readonly layer = Layer.succeed(WidgetStore, WidgetStore.of({ count: Effect.succeed(1) }));",
      "}",
      "export const makeWidgetStore = () => WidgetStore.of({ count: Effect.succeed(1) });",
      "",
    ].join("\n"),
  },
  {
    path: "src/widgets/schemas.ts",
    code: "export const createWidgetId = (raw: string) => `w_${raw}`;\n",
  },
  {
    path: "src/billing/index.ts",
    code: 'export { BillingStore } from "./service.ts";\n',
  },
  {
    path: "src/billing/service.ts",
    code: [
      'import { Context, Effect, Layer } from "effect";',
      "export interface BillingStoreContract {",
      "  readonly balance: Effect.Effect<number>;",
      "}",
      `export class BillingStore extends Context.Service<BillingStore, BillingStoreContract>()("${APP_SLUG}/billing/BillingStore") {`,
      "  static readonly layer = Layer.succeed(BillingStore, BillingStore.of({ balance: Effect.succeed(0) }));",
      "}",
      "",
    ].join("\n"),
  },
  {
    path: "src/billing/internal/secret.ts",
    code: "export const privateLedgerKey = 42;\n",
  },
];

const PLANTED_CASES: readonly PlantedCase[] = [
  {
    id: "http-unstable",
    path: "src/hosts/unrelated.ts",
    code: 'import {HttpClientRequest} from "effect/http";export const other = HttpClientRequest.get("https://example.org");',
    expectRules: ["effecttsgo(unstable-api-usage)"],
  },
  {
    id: "domain-quoted",
    path: "src/widgets/internal/domain-quoted.ts",
    code: 'export class Example { readonly "projectId": string = "demo" }',
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-computed",
    path: "src/widgets/internal/domain-computed.ts",
    code: 'export interface Reader { ["projectId"]: number }',
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-template",
    path: "src/widgets/internal/domain-template.ts",
    code: 'export class Reader { [`projectId`]: string = "demo" }',
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-readonly",
    path: "src/widgets/internal/domain-readonly.ts",
    code: "export interface Reader { projectId: readonly string[] }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-array",
    path: "src/widgets/internal/domain-array.ts",
    code: "export interface Reader { projectId: ReadonlyArray<number> }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-rest",
    path: "src/widgets/internal/domain-rest.ts",
    code: "export function lookup(...projectId: string[]) { return projectId }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-parameter",
    path: "src/widgets/internal/domain-parameter.ts",
    code: "export class Example { constructor(readonly projectId: string) {} }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-factory",
    path: "src/widgets/internal/domain-factory.ts",
    code: "export type Factory = new (projectId: string) => object",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-declare",
    path: "src/widgets/internal/domain-declare.ts",
    code: "export declare function read(projectId: string): void",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "domain-abstract",
    path: "src/widgets/internal/domain-abstract.ts",
    code: "export abstract class Reader { abstract projectId: string }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },

  {
    id: "primitive-domain-field",
    path: "src/widgets/internal/raw-field.ts",
    code: "export interface Target { readonly project: string }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-parameter",
    path: "src/widgets/internal/raw-parameter.ts",
    code: "export function select(userId: number) { return userId }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-callback",
    path: "src/widgets/internal/raw-callback.ts",
    code: "export type Read = (projectId: string | undefined) => void",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-method",
    path: "src/widgets/internal/raw-method.ts",
    code: "export interface Reader { load(projectId: string): void }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-call",
    path: "src/widgets/internal/raw-call.ts",
    code: "export interface Reader { (projectId: string): void }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-construct",
    path: "src/widgets/internal/raw-construct.ts",
    code: "export interface Reader { new (projectId: string): object }",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-class",
    path: "src/widgets/internal/raw-class.ts",
    code: 'export class Reader { readonly projectId: string = "demo" }',
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "primitive-domain-alias",
    path: "src/widgets/internal/raw-alias.ts",
    code: "export type UserId = string",
    expectRules: ["effect-af(no-primitive-domain)"],
  },
  {
    id: "ambient",
    path: "src/widgets/internal/ambient.ts",
    code: 'import { Effect } from "effect"; export const read = Effect.sync(() => Date.now());',
    expectRules: ["effecttsgo(global-date-in-effect)"],
  },
  {
    id: "unsafe",
    path: "src/widgets/internal/unsafe.ts",
    code: 'export const value = JSON.parse("{}");',
    expectRules: ["typescript(no-unsafe-assignment)"],
  },
  {
    id: "promise",
    path: "src/widgets/internal/promise.ts",
    code: "Promise.resolve(1);",
    expectRules: ["typescript(no-floating-promises)"],
  },
  {
    id: "runner",
    path: "src/widgets/internal/runner.ts",
    code: 'import { Effect } from "effect"; export const run = Effect.runPromise(Effect.succeed(1));',
    expectRules: ["eslint(no-restricted-properties)"],
  },
  {
    id: "alias",
    path: "src/adapters/alias.ts",
    code: 'import {runPromise as start} from "effect/Effect"; export const leaked = start;',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "adapter",
    path: "src/adapters/outside.ts",
    code: 'import { Effect } from "effect"; export const run = Effect.runPromise(Effect.succeed(1));',
    expectRules: [
      "eslint(no-restricted-properties)",
      "effect-af(no-run-effect-outside-entrypoint)",
    ],
  },
  {
    id: "host",
    path: "src/hosts/ordinary.ts",
    code: 'import { Effect } from "effect"; export const run = Effect.runPromise(Effect.succeed(1));',
    expectRules: ["effect-af(no-run-effect-outside-entrypoint)"],
  },
  {
    id: "platform",
    path: "src/widgets/internal/host.ts",
    code: 'import { readFile } from "node:fs"; export const read = readFile;',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "floating-effect",
    path: "src/widgets/internal/f01-floating.ts",
    code: 'import { Effect } from "effect";\nexport const f = () => {\n  Effect.succeed(1);\n};\n',
    expectRules: ["effecttsgo(floating-effect)"],
  },
  {
    id: "try-catch-in-effect-gen",
    path: "src/widgets/internal/f02-try-catch.ts",
    code: 'import { Effect } from "effect";\nexport const p = Effect.gen(function* () {\n  try {\n    return yield* Effect.succeed(1);\n  } catch {\n    return 0;\n  }\n});\n',
    expectRules: ["effecttsgo(try-catch-in-effect-gen)"],
  },
  {
    id: "nested-run-promise",
    path: "src/widgets/internal/f03-nested-run.ts",
    code: 'import { Effect } from "effect";\nexport const p = Effect.gen(function* () {\n  return yield* Effect.sync(() => Effect.runPromise(Effect.succeed(1)));\n});\n',
    expectRules: [
      "effecttsgo(run-effect-inside-effect)",
      "effect-af(no-run-effect-outside-entrypoint)",
    ],
  },
  {
    id: "async-local-storage",
    path: "src/widgets/internal/f04-als.ts",
    code: 'import { AsyncLocalStorage } from "node:async_hooks";\nexport const als = new AsyncLocalStorage<string>();\n',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "banned-third-party-packages",
    path: "src/widgets/internal/f05-banned-pkgs.ts",
    code: 'import { z } from "zod/v4";\nimport axios from "axios";\nexport const bad = [z, axios];\n',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "aliased-and-piped-run-effect",
    path: "src/widgets/internal/f06-run-variants.ts",
    code: [
      'import * as E from "effect/Effect";',
      'import { runPromise as exec } from "effect/Effect";',
      'import { Context, Layer } from "effect";',
      "export const leaked1 = E.succeed(1).pipe(E.runPromise);",
      "export const leaked2 = exec(E.succeed(2));",
      "export const leaked3 = E.runPromiseWith(Context.empty())(E.succeed(3));",
      "export const leaked4 = Layer.launch(Layer.empty);",
      "",
    ].join("\n"),
    expectRules: ["effect-af(no-run-effect-outside-entrypoint)"],
  },
  {
    id: "process-env-in-effect",
    path: "src/widgets/internal/f07-env.ts",
    code: 'import { Effect } from "effect";\nexport const read = Effect.sync(() => process.env["API_TOKEN"]);\n',
    expectRules: ["effecttsgo(process-env-in-effect)", "node(no-process-env)"],
  },
  {
    id: "ambient-globals-and-async",
    path: "src/widgets/internal/f08-fetch-async-promise.ts",
    code: 'export async function load() {\n  const raw = new Promise<number>((resolve) => resolve(1));\n  const res = await globalThis.fetch("https://example.com");\n  return [raw, res];\n}\n',
    expectRules: ["oxc(no-async-await)", "eslint(no-restricted-globals)"],
  },
  {
    id: "top-level-await",
    path: "src/widgets/internal/f09-top-await.ts",
    code: "export const waited = await Promise.resolve(1);\n",
    expectRules: ["node(no-top-level-await)", "eslint(no-restricted-globals)"],
  },
  {
    id: "record-cast-and-json-parse",
    path: "src/widgets/internal/f10-cast-json.ts",
    code: "export const parse = (raw: string) => JSON.parse(raw) as Record<string, unknown>;\n",
    expectRules: [
      "typescript(consistent-type-assertions)",
      "effecttsgo(global-json)",
    ],
  },
  {
    id: "module-mutable-state-and-export",
    path: "src/widgets/internal/f11-mutable.ts",
    code: "export let count = 0;\nexport const next = () => ++count;\nexport const cache = new Map<string, string>();\n",
    expectRules: [
      "effect-af(no-module-mutable-state)",
      "import(no-mutable-exports)",
    ],
  },
  {
    id: "promise-in-inline-service-contract",
    path: "src/widgets/internal/f12-promise-contract.ts",
    code: [
      'import { Context } from "effect";',
      `export class BadPromiseService extends Context.Service<BadPromiseService, { readonly load: (id: string) => Promise<string> }>()("${APP_SLUG}/widgets/BadPromiseService") {}`,
      "",
    ].join("\n"),
    expectRules: ["effect-af(no-promise-in-service-contract)"],
  },
  {
    id: "catch-cause-without-interrupt-guard",
    path: "src/widgets/internal/f13-catch-cause.ts",
    code: [
      'import { Cause, Effect } from "effect";',
      "export const p1 = Effect.succeed(1).pipe(Effect.catchCause(() => Effect.succeed(0)));",
      "export const p2 = Effect.succeed(1).pipe(Effect.catchCause((cause) => { Cause.hasInterruptsOnly(cause); return Effect.succeed(0); }));",
      "const opaque = () => Effect.succeed(0);",
      "export const p3 = Effect.succeed(1).pipe(Effect.catchCause(opaque));",
      "",
    ].join("\n"),
    expectRules: ["effect-af(catch-cause-guard)"],
  },
  {
    id: "test-only-flag",
    path: "src/widgets/internal/f14-test-flag.ts",
    code: "export const allowFakeForTest = true;\n",
    expectRules: ["effect-af(no-test-only-flag)"],
  },
  {
    id: "bad-slice-root-file",
    path: "src/widgets/random-helper.ts",
    code: "export const x = 1;\n",
    expectRules: ["effect-af(slice-file-placement)"],
  },
  {
    id: "bad-slice-non-internal-subdir",
    path: "src/widgets/helpers/private.ts",
    code: "export const hidden = 1;\n",
    expectRules: ["effect-af(slice-file-placement)"],
  },
  {
    id: "bad-context-key-wrong-app",
    path: "src/widgets/internal/f17-wrong-app-key.ts",
    code: 'import { Context } from "effect";\nexport class WrongAppService extends Context.Service<WrongAppService, { readonly ok: boolean }>()("other-app/widgets/WrongAppService") {}\n',
    expectRules: ["effect-af(require-context-key)"],
  },
  {
    id: "bad-context-key-wrong-slice",
    path: "src/widgets/internal/f18-wrong-slice-key.ts",
    code: `import { Context } from "effect";\nexport class WrongSliceService extends Context.Service<WrongSliceService, { readonly ok: boolean }>()("${APP_SLUG}/billing/WrongSliceService") {}\n`,
    expectRules: ["effect-af(require-context-key)"],
  },
  {
    id: "bun-test-mock-module",
    path: "tests/f19-mock.test.ts",
    code: 'import { mock } from "bun:test";\nmock.module("../src/widgets/service", () => ({}));\n',
    expectRules: ["effect-af(no-bun-test-module-mock)"],
  },
  {
    id: "bun-test-raw-effect-return",
    path: "tests/f20-raw-effect.test.ts",
    code: 'import { test } from "bun:test";\nimport { Effect } from "effect";\ntest("unexecuted", () => Effect.succeed(1));\n',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "async-callback-returns-local-effect",
    path: "tests/bound.test.ts",
    code: 'import { test, expect } from "bun:test"; import { Effect } from "effect"; const check = Effect.sync(() => expect(1).toBe(2)); test("not run",async () => check);',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "async-callback-returns-imported-effect",
    path: "tests/imported.test.ts",
    code: 'import { test } from "bun:test"; import { check } from "./check.ts"; test("not run",async () => {return check;});',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "named-callback-returns-effect",
    path: "tests/named.test.ts",
    code: 'import { test } from "bun:test"; import { check } from "./check.ts"; const body = async () => check; test("not run", body);',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "promise-wrapped-effect",
    path: "tests/wrapped.test.ts",
    code: 'import { it } from "bun:test"; import { check } from "./check.ts"; it("not run", () => Promise.resolve(check));',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "parameterised-callback-returns-effect",
    path: "tests/rows.test.ts",
    code: 'import { test } from "bun:test"; import { check } from "./check.ts"; test.each([1])("not run", async () => check);',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "ignored-runPromiseExit",
    path: "tests/runPromiseExit.test.ts",
    code: 'import { test } from "bun:test"; import { Effect } from "effect"; import { check } from "./check.ts"; test("ignored failure", async () => Effect.runPromiseExit(check));',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "ignored-runFork",
    path: "tests/runFork.test.ts",
    code: 'import { test } from "bun:test"; import { Effect } from "effect"; import { check } from "./check.ts"; test("ignored failure", async () => Effect.runFork(check));',
    expectRules: ["effect-af(test-returns-promise)"],
  },
  {
    id: "interruption-predicate",
    path: "src/widgets/internal/interrupted.ts",
    code: 'import { Effect } from "effect"; export const ignored = Effect.interrupt.pipe(Effect.catchCauseIf(() => true, () => Effect.void));',
    expectRules: ["effect-af(catch-cause-guard)"],
  },
  {
    id: "missing-switch-case",
    path: "src/widgets/internal/switch.ts",
    code: 'export function check(value: "a" | "b") { switch(value) {case "a":return true;default:return false;} }',
    expectRules: ["typescript(switch-exhaustiveness-check)"],
  },
  {
    id: "fetch-only",
    path: "src/widgets/internal/fetch.ts",
    code: 'export const load = () => globalThis.fetch("https://example.invalid");',
    expectRules: ["eslint(no-restricted-globals)"],
  },
  {
    id: "lower-layer-imports-slice",
    path: "src/config/f21-layer-leak.ts",
    code: 'import { WidgetStore } from "../widgets/service.ts";\nexport const leaked = WidgetStore;\n',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "cross-slice-private-import",
    path: "src/widgets/internal/f22-private-import.ts",
    code: 'import { privateLedgerKey } from "../../billing/internal/secret.ts";\nexport const leaked = privateLedgerKey;\n',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "undeclared-neighbour-import",
    path: "src/billing/internal/f23-undeclared-neighbour.ts",
    code: 'import { WidgetStore } from "../../widgets/service.ts";\nexport const leaked = WidgetStore;\n',
    expectRules: ["eslint(no-restricted-imports)"],
  },
  {
    id: "service-constructor-import",
    path: "src/widgets/internal/f24-ctor-import.ts",
    code: 'import { makeWidgetStore } from "../service.ts";\nexport const leaked = makeWidgetStore;\n',
    expectRules: ["effect-af(no-service-constructor-imports)"],
  },
  {
    id: "import-cycle-a",
    path: "src/widgets/internal/f25-cycle-a.ts",
    code: 'import { cycleB } from "./f25-cycle-b.ts";\nexport const cycleA = () => cycleB;\n',
    expectRules: ["import(no-cycle)"],
  },
  {
    id: "import-cycle-b",
    path: "src/widgets/internal/f25-cycle-b.ts",
    code: 'import { cycleA } from "./f25-cycle-a.ts";\nexport const cycleB = () => cycleA;\n',
    expectRules: ["import(no-cycle)"],
  },
];

const VALID_CASES: readonly FixtureFile[] = [
  {
    path: "src/widgets/internal/typed-field.ts",
    code: 'import { Schema } from "effect"; const projectId = "label"; const ProjectId = Schema.String.pipe(Schema.brand("ProjectId")); export interface Reader { [projectId]: string; readonly projectId: ReadonlyArray<typeof ProjectId.Type> }',
  },
  {
    path: "src/adapters/allowed.ts",
    code: 'export const read = () => fetch("https://example.invalid");',
  },
  {
    path: "src/widgets/internal/n01-valid-catch-cause.ts",
    code: [
      'import { Cause, Effect } from "effect";',
      "export const guarded = Effect.catchCauseIf(Effect.void, (cause) => !Cause.hasInterruptsOnly(cause), () => Effect.void);",
      "export const safe = (eff: Effect.Effect<number, string>) =>",
      "  eff.pipe(",
      "    Effect.catchCauseIf(",
      "      (cause) => !Cause.hasInterruptsOnly(cause),",
      '      () => Effect.logError("failed").pipe(Effect.as(0)),',
      "    ),",
      "  );",
      "",
    ].join("\n"),
  },
  {
    path: "src/widgets/internal/n02-valid-public-neighbour-and-pure-factory.ts",
    code: [
      'import { HttpClient } from "effect/http";',
      'import { BillingStore } from "../../billing/service.ts";',
      'import { createWidgetId } from "../schemas.ts";',
      'export const ok = [HttpClient, BillingStore, createWidgetId("1")];',
      "",
    ].join("\n"),
  },
  {
    path: "src/hosts/webhook-bridge.ts",
    code: [
      'import { Effect } from "effect";',
      "export const handleWebhook = () => Effect.runPromise(Effect.succeed(1));",
      "",
    ].join("\n"),
  },
  {
    path: "tests/check.ts",
    code: 'import { expect } from "bun:test"; import { Effect } from "effect"; export const check = Effect.sync(() => expect(1).toBe(2));',
  },
  {
    path: "tests/executes.test.ts",
    code: 'import { test } from "bun:test"; import { Effect } from "effect"; import { check } from "./check.ts"; test("run", () => Effect.runPromise(check)); test("async run", async () => Effect.runPromise(check));',
  },
  {
    path: "tests/awaited.test.ts",
    code: 'import { test } from "bun:test"; import { Effect } from "effect"; import { check } from "./check.ts"; test("run", async () => { await Effect.runPromise(check); });',
  },
  {
    path: "tests/n04-valid.test.ts",
    code: [
      'import { expect, test } from "bun:test";',
      'import { Effect } from "effect";',
      "interface TestFixtureResult {",
      "  readonly pending: Promise<number>;",
      "}",
      "export const createFixtureForTest = (pending: Promise<number>): TestFixtureResult => ({ pending });",
      'test("runs via Effect.runPromise", () =>',
      "  Effect.runPromise(",
      "    Effect.succeed(42).pipe(Effect.tap((n) => Effect.sync(() => expect(n).toBe(42)))),",
      "  ));",
      'test("runs via pipe(Effect.runPromise)", () =>',
      "  Effect.succeed(7).pipe(",
      "    Effect.tap((n) => Effect.sync(() => expect(n).toBe(7))),",
      "    Effect.runPromise,",
      "  ));",
      "",
    ].join("\n"),
  },
];

let workDir = "";

beforeAll(() => {
  mkdirSync(FENCE_PARENT, { recursive: true });
  workDir = mkdtempSync(join(FENCE_PARENT, "run-"));

  mkdirSync(join(workDir, "tests"), { recursive: true });
  mkdirSync(join(workDir, "tools/oxlint"), { recursive: true });

  cpSync(join(ROOT, "tsconfig.json"), join(workDir, "tsconfig.json"));
  cpSync(
    join(ROOT, "tests/tsconfig.json"),
    join(workDir, "tests/tsconfig.json"),
  );
  mkdirSync(join(workDir, "src"));
  writeFileSync(
    join(workDir, "src/tsconfig.json"),
    JSON.stringify({
      extends: "../tsconfig.json",
      compilerOptions: { types: ["bun"], lib: ["ES2023"] },
      include: ["**/*.ts"],
      exclude: [],
    }),
  );
  cpSync(join(ROOT, "oxlint.config.ts"), join(workDir, "oxlint.config.ts"));
  cpSync(
    join(ROOT, "tools/oxlint/architecture-overrides.ts"),
    join(workDir, "tools/oxlint/architecture-overrides.ts"),
  );
  cpSync(
    join(ROOT, "tools/oxlint/effect-af.ts"),
    join(workDir, "tools/oxlint/effect-af.ts"),
  );

  // Augment workspace policy with a second slice (`billing`) and a declared host
  // bridge (`src/hosts/webhook-bridge.ts`) so cross-slice and hostBridge rules are fenced.
  const basePolicy = Schema.decodeUnknownSync(FencePolicySchema)(
    JSON.parse(
      readFileSync(join(ROOT, "tests/architecture-policy.json"), "utf8"),
    ),
  );
  const augmentedPolicy = {
    ...basePolicy,
    hostBridges: [...basePolicy.hostBridges, "src/hosts/webhook-bridge.ts"],
    slices: {
      ...basePolicy.slices,
      config: {
        layer: "config",
        dir: "src/config",
        public: ["*"],
        neighbours: [],
        required: [],
      },
      widgets: {
        layer: "slices",
        dir: "src/widgets",
        public: ["src/widgets/service.ts"],
        neighbours: ["billing"],
        required: [],
      },
      billing: {
        layer: "slices",
        dir: "src/billing",
        public: ["src/billing/index.ts", "src/billing/service.ts"],
        neighbours: [],
        required: [],
      },
    },
  };
  writeFileSync(
    join(workDir, "tests/architecture-policy.json"),
    `${JSON.stringify(augmentedPolicy, null, 2)}\n`,
  );

  for (const item of [...BASE_FIXTURES, ...PLANTED_CASES, ...VALID_CASES]) {
    const dest = join(workDir, item.path);
    mkdirSync(dirname(dest), { recursive: true });
    writeFileSync(dest, item.code);
  }
});

afterAll(() => {
  if (workDir) {
    rmSync(workDir, { recursive: true, force: true });
  }
});

test("planted-bug fence catches every banned Effect AF pattern and passes valid controls", () => {
  const result = Bun.spawnSync(
    [
      "bun",
      "x",
      "--bun",
      "--no-install",
      "effect-tsgo",
      "oxlint",
      "-c",
      "oxlint.config.ts",
      "--no-ignore=vcs",
      "--type-aware",
      "--deny-warnings",
      "--format",
      "json",
      "src",
      "tests",
    ],
    {
      cwd: workDir,
      stdout: "pipe",
      stderr: "pipe",
      timeout: 45_000,
    },
  );

  const stdout = result.stdout.toString();
  const stderr = result.stderr.toString();
  expect(
    result.signalCode ?? null,
    `oxlint terminated by signal ${String(result.signalCode)}; stderr:\n${stderr}`,
  ).toBeNull();
  expect(
    stdout.trim().length,
    `oxlint produced empty JSON stdout (exit ${String(result.exitCode)}); stderr:\n${stderr}`,
  ).toBeGreaterThan(0);
  expect(result.exitCode).toBe(1);

  const parsed = Schema.decodeUnknownSync(OxlintOutputSchema)(
    JSON.parse(stdout),
  );
  const expectedMinFiles =
    BASE_FIXTURES.length + PLANTED_CASES.length + VALID_CASES.length;
  expect(
    parsed.number_of_files ?? 0,
    `oxlint linted too few files (possible .gitignore filtering); stderr:\n${stderr}`,
  ).toBeGreaterThanOrEqual(expectedMinFiles);

  const countsByFileAndRule = new Map<string, number>();
  const rulesByFile = new Map<string, Set<string>>();
  for (const diag of parsed.diagnostics) {
    if (!diag.filename || !diag.code) {
      continue;
    }
    const normalized = diag.filename.replaceAll("\\", "/");
    const bucket = rulesByFile.get(normalized) ?? new Set<string>();
    bucket.add(diag.code);
    rulesByFile.set(normalized, bucket);
    const key = `${normalized}::${diag.code}`;
    countsByFileAndRule.set(key, (countsByFileAndRule.get(key) ?? 0) + 1);
  }

  // Verify all 4 run-effect variants and all 3 unsafe catchCause variants fire individually.
  expect(
    countsByFileAndRule.get(
      "src/widgets/internal/f06-run-variants.ts::effect-af(no-run-effect-outside-entrypoint)",
    ),
  ).toBe(4);
  expect(
    countsByFileAndRule.get(
      "src/widgets/internal/f13-catch-cause.ts::effect-af(catch-cause-guard)",
    ),
  ).toBe(3);

  for (const planted of PLANTED_CASES) {
    const observed = rulesByFile.get(planted.path) ?? new Set<string>();
    for (const expectedRule of planted.expectRules) {
      expect(
        observed.has(expectedRule),
        `Planted case "${planted.id}" (${planted.path}) expected rule "${expectedRule}", observed: [${[...observed].join(", ")}]`,
      ).toBe(true);
    }
  }

  for (const valid of [...BASE_FIXTURES, ...VALID_CASES]) {
    const observed = [...(rulesByFile.get(valid.path) ?? [])];
    expect(
      observed,
      `Valid control ${valid.path} should have zero diagnostics, got: [${observed.join(", ")}]`,
    ).toEqual([]);
  }
}, 60_000);
