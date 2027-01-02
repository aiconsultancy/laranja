// Adapted from AICD Effect AF 1.1.0 (MIT). See tools/oxlint/LICENSE and docs/quality.md.
import { expect, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  readdirSync,
  readFileSync,
  realpathSync,
  statSync,
} from "node:fs";
import { isBuiltin } from "node:module";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";

import { Schema } from "effect";
import {
  isCallExpression,
  isExportDeclaration,
  isExternalModuleReference,
  isIdentifier,
  isPropertyAccessExpression,
  isNamedImports,
  type SourceFile,
  isImportDeclaration,
  isImportEqualsDeclaration,
  isImportTypeNode,
  isLiteralTypeNode,
  isNoSubstitutionTemplateLiteral,
  isStringLiteral,
  SyntaxKind,
  type Node,
} from "typescript/ast";
import { API } from "typescript/async";

import { buildArchitectureOverrides } from "../tools/oxlint/architecture-overrides.ts";
import rawPolicy from "./architecture-policy.json" with { type: "json" };

const ROOT = realpathSync(fileURLToPath(new URL("..", import.meta.url)));
const SRC = join(ROOT, "src");
const SOURCE_EXTENSION = /\.ts$/;
const KEBAB_DIR = /^[a-z][a-z0-9-]*$/;

const SlicePolicySchema = Schema.Struct({
  layer: Schema.String,
  dir: Schema.String,
  required: Schema.Array(Schema.String),
  public: Schema.Array(Schema.String),
  neighbours: Schema.Array(Schema.String),
  retained: Schema.optionalKey(
    Schema.Record(Schema.String, Schema.Literals(["store", "service"])),
  ),
});

const PolicySchema = Schema.Struct({
  layers: Schema.Array(Schema.String),
  maxNonBlankLines: Schema.Number,
  softLineLimit: Schema.Number,
  rootAllowed: Schema.Array(Schema.String),
  hostBridges: Schema.Array(Schema.String),
  slices: Schema.Record(Schema.String, SlicePolicySchema),
});

type SlicePolicy = typeof SlicePolicySchema.Type;
type Policy = typeof PolicySchema.Type;
type SourceGraph = ReadonlyMap<string, ReadonlySet<string>>;

const policy = Schema.decodeSync(PolicySchema)(rawPolicy);

function portable(path: string): string {
  return path.replaceAll("\\", "/");
}

function insideRoot(absPath: string): boolean {
  const rel = relative(ROOT, absPath);
  return rel !== "" && !rel.startsWith("..") && !isAbsolute(rel);
}

function listFiles(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) {
    return acc;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      listFiles(full, acc);
    } else if (entry.isFile() || entry.isSymbolicLink()) {
      acc.push(portable(relative(ROOT, full)));
    }
  }
  return acc.sort((a, b) => a.localeCompare(b));
}

function listDirectories(dir: string, acc: string[] = []): string[] {
  if (!existsSync(dir)) {
    return acc;
  }
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    if (entry.isDirectory()) {
      const full = join(dir, entry.name);
      acc.push(portable(relative(ROOT, full)));
      listDirectories(full, acc);
    }
  }
  return acc.sort((a, b) => a.localeCompare(b));
}

function ownerOf(
  file: string,
  activePolicy: Policy,
): readonly [string, SlicePolicy] | undefined {
  if (activePolicy.rootAllowed.includes(file)) {
    const core = activePolicy.slices["core"];
    return core ? ["core", core] : undefined;
  }
  return Object.entries(activePolicy.slices).find(([, slice]) =>
    file.startsWith(`${slice.dir}/`),
  );
}

function validatePolicySemantics(activePolicy: Policy): string[] {
  const violations: string[] = [];
  const layerSet = new Set(activePolicy.layers);
  const seenDirs = new Set<string>();

  for (const [name, slice] of Object.entries(activePolicy.slices)) {
    if (slice.dir !== "src/" + name || !KEBAB_DIR.test(name))
      violations.push("policy:invalid-dir:" + slice.dir);
    if (!layerSet.has(slice.layer)) {
      violations.push(`policy:unknown-layer:${name}:${slice.layer}`);
    }
    if (seenDirs.has(slice.dir)) {
      violations.push(`policy:duplicate-dir:${slice.dir}`);
    }
    seenDirs.add(slice.dir);

    for (const neighbour of slice.neighbours) {
      if (!(neighbour in activePolicy.slices)) {
        violations.push(`policy:unknown-neighbour:${name}:${neighbour}`);
      }
    }
    for (const pub of slice.public) {
      if (pub !== "*" && !pub.startsWith(`${slice.dir}/`)) {
        violations.push(`policy:public-not-owned:${name}:${pub}`);
      }
    }
    for (const retainedPath of Object.keys(slice.retained ?? {})) {
      if (!retainedPath.startsWith(`${slice.dir}/`)) {
        violations.push(`policy:retained-not-owned:${name}:${retainedPath}`);
      }
    }
  }

  for (const file of activePolicy.rootAllowed) {
    if (!/^src\/[a-z][a-z0-9-]*\.ts$/.test(file))
      violations.push("policy:invalid-root:" + file);
  }
  for (const bridge of activePolicy.hostBridges) {
    const owner = ownerOf(bridge, activePolicy);
    if (
      !owner ||
      (owner[1].layer !== "app" && owner[1].layer !== "transports")
    ) {
      violations.push(`policy:invalid-host-bridge:${bridge}`);
    }
  }

  return violations.sort((a, b) => a.localeCompare(b));
}

// Collect the common Effect Schema bindings before visiting calls, including
// aliases and imports placed after a declaration. Ignore unrelated .brand APIs.
function schemaImports(source: SourceFile) {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (
      !isImportDeclaration(statement) ||
      !isStringLiteral(statement.moduleSpecifier) ||
      statement.moduleSpecifier.text !== "effect"
    )
      continue;
    const bindings = statement.importClause?.namedBindings;
    if (!bindings || !isNamedImports(bindings)) continue;
    for (const binding of bindings.elements) {
      if ((binding.propertyName ?? binding.name).text === "Schema")
        names.add(binding.name.text);
    }
  }
  return names;
}

function scanSource(
  node: SourceFile,
  file: string,
  violations: string[],
  brands: Map<string, string>,
): readonly string[] {
  const schemas = schemaImports(node);
  const imports = new Set<string>();

  const recordLiteral = (value: Node | undefined): boolean => {
    if (
      value &&
      (isStringLiteral(value) || isNoSubstitutionTemplateLiteral(value))
    ) {
      imports.add(value.text);
      return true;
    }
    return false;
  };

  const visit = (child: Node): void => {
    if (
      isCallExpression(child) &&
      isPropertyAccessExpression(child.expression) &&
      child.expression.name.text === "brand" &&
      isIdentifier(child.expression.expression) &&
      schemas.has(child.expression.expression.text)
    ) {
      const key = child.arguments[0];
      if (
        !key ||
        !(isStringLiteral(key) || isNoSubstitutionTemplateLiteral(key))
      ) {
        violations.push("nonliteral-brand:" + file);
      } else {
        const previous = brands.get(key.text);
        if (previous)
          violations.push(
            "duplicate-brand:" + key.text + ":" + previous + ":" + file,
          );
        else brands.set(key.text, file);
      }
    }
    if (isImportDeclaration(child) || isExportDeclaration(child)) {
      recordLiteral(child.moduleSpecifier);
    } else if (isImportTypeNode(child) && isLiteralTypeNode(child.argument)) {
      recordLiteral(child.argument.literal);
    } else if (
      isCallExpression(child) &&
      (child.expression.kind === SyntaxKind.ImportKeyword ||
        (isIdentifier(child.expression) && child.expression.text === "require"))
    ) {
      const arg = child.arguments[0];
      if (!recordLiteral(arg)) {
        violations.push(`nonliteral-import:${file}`);
      }
    } else if (
      isImportEqualsDeclaration(child) &&
      isExternalModuleReference(child.moduleReference)
    ) {
      recordLiteral(child.moduleReference.expression);
    }

    child.forEachChild(visit);
  };

  visit(node);
  return [...imports].sort((a, b) => a.localeCompare(b));
}

function resolveImportTarget(
  fromFile: string,
  specifier: string,
  violations: string[],
): string | undefined {
  if (isAbsolute(specifier) || specifier.startsWith("file:")) {
    violations.push(`absolute-import:${fromFile}:${specifier}`);
    return undefined;
  }

  const fromAbs = join(ROOT, fromFile);
  if (specifier.startsWith(".")) {
    const rawTarget = resolve(dirname(fromAbs), specifier);
    if (!insideRoot(rawTarget)) {
      violations.push(`outside-repo:${fromFile}:${specifier}`);
      return undefined;
    }
    try {
      const resolved = Bun.resolveSync(specifier, dirname(fromAbs));
      if (!insideRoot(resolved)) {
        violations.push(`outside-repo:${fromFile}:${specifier}`);
        return undefined;
      }
      const stat = lstatSync(resolved);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        violations.push(`invalid-target:${fromFile}:${specifier}`);
        return undefined;
      }
      return portable(relative(ROOT, resolved));
    } catch {
      violations.push(`unresolved-import:${fromFile}:${specifier}`);
      return undefined;
    }
  }

  if (isBuiltin(specifier) || specifier.startsWith("bun:")) {
    return undefined;
  }

  let resolved: string;
  try {
    resolved = Bun.resolveSync(specifier, dirname(fromAbs));
  } catch {
    if (
      specifier.startsWith("@/") ||
      specifier.startsWith("~/") ||
      specifier.startsWith("#")
    ) {
      violations.push(`unresolved-import:${fromFile}:${specifier}`);
    }
    return undefined;
  }

  if (!isAbsolute(resolved)) {
    return undefined;
  }
  const rel = portable(relative(ROOT, resolved));
  if (rel.split("/").includes("node_modules") || !insideRoot(resolved)) {
    return undefined;
  }
  return rel;
}

async function buildSourceGraph(
  files: readonly string[],
  violations: string[],
): Promise<SourceGraph> {
  const brands = new Map<string, string>();
  const graph = new Map<string, Set<string>>(
    files.map((file) => [file, new Set<string>()]),
  );

  // Use TypeScript 7's native parser directly so type-only edges are preserved
  // while comments/strings are ignored and no production module is executed.
  const api = new API({ cwd: ROOT });

  try {
    for (const file of files) {
      const abs = join(ROOT, file);
      const content = readFileSync(abs, "utf8");
      const retained = await api.createSourceFile(abs, content);
      try {
        const edges = graph.get(file);
        if (!edges) {
          continue;
        }

        for (const specifier of scanSource(
          retained.sourceFile,
          file,
          violations,
          brands,
        )) {
          const target = resolveImportTarget(file, specifier, violations);
          if (!target) {
            continue;
          }
          if (graph.has(target)) {
            edges.add(target);
          } else {
            violations.push(`outside-src-graph:${file} -> ${target}`);
          }
        }
      } finally {
        await retained.dispose();
      }
    }
  } finally {
    await api.close();
  }

  return graph;
}

function findCycles(graph: SourceGraph): string[][] {
  const visited = new Set<string>();
  const active = new Set<string>();
  const stack: string[] = [];
  const cycles: string[][] = [];

  function dfs(node: string): void {
    visited.add(node);
    active.add(node);
    stack.push(node);

    for (const next of graph.get(node) ?? []) {
      if (!visited.has(next)) {
        dfs(next);
      } else if (active.has(next)) {
        const start = stack.indexOf(next);
        cycles.push([...stack.slice(start), next]);
      }
    }

    stack.pop();
    active.delete(node);
  }

  for (const node of graph.keys()) {
    if (!visited.has(node)) {
      dfs(node);
    }
  }
  return cycles;
}

// A file that only tests import still looks used to lint and coverage.
function findUnused(
  graph: SourceGraph,
  entryPoints: readonly string[],
): string[] {
  const used = new Set(entryPoints);
  // A Set also visits the members added while it is being iterated.
  for (const file of used) {
    for (const target of graph.get(file) ?? []) used.add(target);
  }
  return [...graph.keys()].filter((file) => !used.has(file));
}

function evaluateBoundaries(
  graph: SourceGraph,
  activePolicy: Policy,
): string[] {
  const violations = [...validatePolicySemantics(activePolicy)];
  const layerIndex = new Map(
    activePolicy.layers.map((layer, index) => [layer, index]),
  );
  const consumersByTarget = new Map<string, Set<string>>();

  for (const [file, targets] of graph) {
    const fromOwner = ownerOf(file, activePolicy);
    if (!fromOwner) {
      violations.push(`unowned:${file}`);
      continue;
    }
    const [fromName, fromSlice] = fromOwner;
    const fromRank = layerIndex.get(fromSlice.layer);

    for (const target of targets) {
      const toOwner = ownerOf(target, activePolicy);
      if (!toOwner) {
        violations.push(`unowned:${target}`);
        continue;
      }
      const [toName, toSlice] = toOwner;
      const toRank = layerIndex.get(toSlice.layer);

      if (fromSlice.layer !== "lib" && fromSlice.layer !== "shared") {
        const consumers = consumersByTarget.get(target) ?? new Set<string>();
        consumers.add(fromName);
        consumersByTarget.set(target, consumers);
      }

      if (fromName === toName) {
        continue;
      }

      if (fromRank === undefined || toRank === undefined) {
        violations.push(`unknown-layer-edge:${file} -> ${target}`);
        continue;
      }
      if (toRank > fromRank) {
        violations.push(
          `direction:${file} (${fromSlice.layer}) -> ${target} (${toSlice.layer})`,
        );
      }
      if (!toSlice.public.includes("*") && !toSlice.public.includes(target)) {
        violations.push(`private:${file} -> ${target}`);
      }
      if (!fromSlice.neighbours.includes(toName)) {
        violations.push(
          `neighbour:${fromName} (${file}) -> ${toName} (${target})`,
        );
      }
    }
  }

  // Rule of Three: count distinct non-shared consuming slices (never tests or lib/shared).
  for (const file of graph.keys()) {
    const owner = ownerOf(file, activePolicy);
    if (!owner) {
      continue;
    }
    const [, slice] = owner;
    const consumers = consumersByTarget.get(file)?.size ?? 0;

    if (slice.layer === "lib" || slice.layer === "shared") {
      if (consumers < 3) {
        violations.push(`rule-three:underused:${file}`);
      }
    } else if (
      slice.layer === "slices" &&
      !slice.public.includes("*") &&
      !slice.public.includes(file) &&
      !(slice.retained && file in slice.retained) &&
      consumers >= 3
    ) {
      violations.push(`rule-three:extract:${file}`);
    }
  }

  for (const cycle of findCycles(graph)) {
    violations.push(`cycle:${cycle.join(" -> ")}`);
  }
  for (const file of findUnused(graph, activePolicy.hostBridges)) {
    violations.push(`unused:${file}`);
  }

  return violations.sort((a, b) => a.localeCompare(b));
}

test("architecture policy is valid and drives oxlint overrides", () => {
  expect(validatePolicySemantics(policy)).toEqual([]);

  const configSource = readFileSync(join(ROOT, "oxlint.config.ts"), "utf8");
  expect(configSource).toContain("./tests/architecture-policy.json");
  expect(configSource).toContain("./tools/oxlint/architecture-overrides.ts");
  expect(configSource).toContain("buildArchitectureOverrides(");

  const overrides = buildArchitectureOverrides(policy);
  for (const slice of Object.values(policy.slices)) {
    expect(
      overrides.some((entry) => entry.files.includes(`${slice.dir}/**/*.ts`)),
    ).toBe(true);
  }
  const bridgeOverride = overrides.find(
    (entry) =>
      entry.rules["effect-af/no-run-effect-outside-entrypoint"] === "off",
  );
  expect(bridgeOverride?.files ?? []).toEqual([...policy.hostBridges]);
});

test("folder structure, directory ownership, file extensions, and required files", () => {
  const violations: string[] = [];
  const sliceEntries = Object.entries(policy.slices);

  for (const dir of listDirectories(SRC)) {
    const base = dir.split("/").at(-1) ?? "";
    if (!KEBAB_DIR.test(base)) {
      violations.push(`directory-case:${dir}`);
    }
    const owner = sliceEntries.find(
      ([, slice]) => dir === slice.dir || dir.startsWith(`${slice.dir}/`),
    );
    if (!owner) {
      violations.push(`undeclared-dir:${dir}`);
      continue;
    }
    const [, slice] = owner;
    if (
      slice.layer === "slices" &&
      dir !== slice.dir &&
      dir !== `${slice.dir}/internal` &&
      !dir.startsWith(`${slice.dir}/internal/`)
    ) {
      violations.push(`non-internal-slice-dir:${dir}`);
    }
  }

  for (const file of listFiles(SRC)) {
    const abs = join(ROOT, file);
    const stat = lstatSync(abs);
    if (stat.isSymbolicLink() || !stat.isFile()) {
      violations.push(`non-regular-file:${file}`);
      continue;
    }
    if (file === "src/hosts/schema.sql" || file === "src/hosts/tsconfig.json")
      continue;
    if (!SOURCE_EXTENSION.test(file)) {
      violations.push(`unexpected-extension:${file}`);
      continue;
    }
    const owner = ownerOf(file, policy);
    if (!owner) {
      violations.push(`unowned:${file}`);
      continue;
    }
    const [, slice] = owner;
    if (slice.layer === "slices") {
      const rel = file.slice(slice.dir.length + 1);
      if (rel.includes("/") && !rel.startsWith("internal/")) {
        violations.push(`non-internal-slice-file:${file}`);
      }
    }
  }

  for (const file of [...policy.rootAllowed, ...policy.hostBridges]) {
    const abs = join(ROOT, file);
    if (!existsSync(abs) || !statSync(abs).isFile()) {
      violations.push(`missing-entrypoint:${file}`);
    }
  }

  for (const [name, slice] of sliceEntries) {
    if (slice.layer === "slices") {
      for (const file of [
        "index.ts",
        "service.ts",
        "schemas.ts",
        "errors.ts",
      ]) {
        if (!slice.required.includes(file))
          violations.push("policy:missing-required:" + name + "/" + file);
      }
      for (const file of slice.public) {
        if (
          ![slice.dir + "/index.ts", slice.dir + "/service.ts"].includes(file)
        )
          violations.push("policy:private-entry:" + file);
      }
    }
    const absDir = join(ROOT, slice.dir);
    if (slice.required.length > 0 && !existsSync(absDir)) {
      violations.push(`missing-slice-dir:${name}:${slice.dir}`);
      continue;
    }
    if (!existsSync(absDir)) {
      continue;
    }
    for (const req of slice.required) {
      const full = join(absDir, req);
      if (!existsSync(full) || !statSync(full).isFile()) {
        violations.push(`missing-required:${slice.dir}/${req}`);
      }
    }
  }

  expect(violations).toEqual([]);
});

test("Effect brands have a single definition across source files", async () => {
  const api = new API({ cwd: ROOT });
  const brands = new Map<string, string>();
  const violations: string[] = [];
  async function scan(file: string, code: string) {
    const retained = await api.createSourceFile(join(ROOT, file), code);
    try {
      scanSource(retained.sourceFile, file, violations, brands);
    } finally {
      await retained.dispose();
    }
  }
  try {
    await scan(
      "a.ts",
      'import {Schema} from "effect"; Schema.String.pipe(Schema.brand("ProjectId"));',
    );
    await scan(
      "b.ts",
      'import {Schema as S} from "effect"; S.String.pipe(S.brand("ProjectId")); S.brand(key); unrelated.brand("ProjectId"); // S.brand("ProjectId")',
    );
    expect(violations).toEqual([
      "duplicate-brand:ProjectId:a.ts:b.ts",
      "nonliteral-brand:b.ts",
    ]);
  } finally {
    await api.close();
  }
});

test("AST dependency graph, boundaries, Rule of Three, cycles, and file size caps", async () => {
  const files = listFiles(SRC).filter((file) => SOURCE_EXTENSION.test(file));
  const violations: string[] = [];

  for (const file of files) {
    const content = readFileSync(join(ROOT, file), "utf8");
    const nonBlank = content
      .split(/\r?\n/)
      .filter((line) => line.trim().length > 0).length;
    if (nonBlank > policy.maxNonBlankLines) {
      violations.push(
        `size:${file} (${String(nonBlank)} > ${String(policy.maxNonBlankLines)} non-blank lines)`,
      );
    }
  }

  const graph = files.length
    ? await buildSourceGraph(files, violations)
    : new Map<string, Set<string>>();
  violations.push(...evaluateBoundaries(graph, policy));

  expect(violations).toEqual([]);
});

test("Rule of Three counts distinct consuming slices and respects retained exceptions", () => {
  const fixturePolicy: Policy = {
    layers: ["lib", "shared", "contracts", "config", "slices", "app"],
    maxNonBlankLines: 1000,
    softLineLimit: 500,
    rootAllowed: [],
    hostBridges: [],
    slices: {
      lib: {
        layer: "lib",
        dir: "src/lib",
        required: [],
        public: ["*"],
        neighbours: [],
      },
      shared: {
        layer: "shared",
        dir: "src/shared",
        required: [],
        public: ["*"],
        neighbours: ["lib"],
      },
      alpha: {
        layer: "slices",
        dir: "src/alpha",
        required: [],
        public: ["src/alpha/service.ts"],
        neighbours: ["lib", "shared", "beta"],
      },
      beta: {
        layer: "slices",
        dir: "src/beta",
        required: [],
        public: ["src/beta/service.ts"],
        neighbours: ["lib", "shared"],
      },
      gamma: {
        layer: "slices",
        dir: "src/gamma",
        required: [],
        public: ["src/gamma/service.ts"],
        neighbours: ["lib", "shared", "beta"],
      },
      app: {
        layer: "app",
        dir: "src/app",
        required: [],
        public: ["src/app/layer.ts"],
        neighbours: ["lib", "shared", "alpha", "beta", "gamma"],
      },
    },
  };

  expect(validatePolicySemantics(fixturePolicy)).toEqual([]);
  const invalid = evaluateBoundaries(
    new Map([
      ["src/alpha/service.ts", new Set(["src/beta/internal/store.ts"])],
      ["src/beta/internal/store.ts", new Set(["src/alpha/service.ts"])],
    ]),
    fixturePolicy,
  );
  expect(invalid).toContain(
    "private:src/alpha/service.ts -> src/beta/internal/store.ts",
  );
  expect(invalid.some((issue) => issue.startsWith("neighbour:beta"))).toBe(
    true,
  );
  expect(invalid.some((issue) => issue.startsWith("cycle:"))).toBe(true);

  const singleSliceConsumers: SourceGraph = new Map([
    ["src/lib/helper.ts", new Set()],
    ["src/shared/model.ts", new Set(["src/lib/helper.ts"])],
    ["src/alpha/service.ts", new Set(["src/lib/helper.ts"])],
    ["src/alpha/internal/a.ts", new Set(["src/lib/helper.ts"])],
    ["src/alpha/internal/b.ts", new Set(["src/lib/helper.ts"])],
  ]);
  expect(evaluateBoundaries(singleSliceConsumers, fixturePolicy)).toContain(
    "rule-three:underused:src/lib/helper.ts",
  );

  const threeSliceConsumers: SourceGraph = new Map([
    ["src/lib/helper.ts", new Set()],
    ["src/beta/internal/store.ts", new Set()],
    [
      "src/alpha/service.ts",
      new Set(["src/lib/helper.ts", "src/beta/internal/store.ts"]),
    ],
    [
      "src/beta/service.ts",
      new Set(["src/lib/helper.ts", "src/beta/internal/store.ts"]),
    ],
    [
      "src/gamma/service.ts",
      new Set(["src/lib/helper.ts", "src/beta/internal/store.ts"]),
    ],
  ]);
  const threeViolations = evaluateBoundaries(
    threeSliceConsumers,
    fixturePolicy,
  );
  expect(threeViolations).not.toContain(
    "rule-three:underused:src/lib/helper.ts",
  );
  expect(threeViolations).toContain(
    "rule-three:extract:src/beta/internal/store.ts",
  );

  const betaSlice = fixturePolicy.slices["beta"];
  if (!betaSlice) {
    throw new Error("Missing beta fixture slice");
  }
  const retainedPolicy: Policy = {
    ...fixturePolicy,
    slices: {
      ...fixturePolicy.slices,
      beta: {
        ...betaSlice,
        retained: { "src/beta/internal/store.ts": "store" },
      },
    },
  };
  expect(
    evaluateBoundaries(threeSliceConsumers, retainedPolicy).filter((entry) =>
      entry.startsWith("rule-three:"),
    ),
  ).toEqual([]);
});
