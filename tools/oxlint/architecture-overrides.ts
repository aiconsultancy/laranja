// Adapted from AICD Effect AF 1.1.0 (MIT). See tools/oxlint/LICENSE and docs/quality.md.
import type { OxlintConfig } from "oxlint";
type Rules = NonNullable<
  NonNullable<OxlintConfig["overrides"]>[number]["rules"]
>;
export interface ArchitectureSlicePolicy {
  readonly layer: string;
  readonly dir: string;
  readonly required: readonly string[];
  readonly public: readonly string[];
  readonly neighbours: readonly string[];
  readonly retained?: Readonly<Record<string, string>>;
}

export interface ArchitecturePolicy {
  readonly layers: readonly string[];
  readonly maxNonBlankLines: number;
  readonly softLineLimit: number;
  readonly rootAllowed: readonly string[];
  readonly hostBridges: readonly string[];
  readonly slices: Readonly<Record<string, ArchitectureSlicePolicy>>;
}

export interface RestrictedImportPath {
  readonly name: string;
  readonly message: string;
}

export interface RestrictedImportPattern {
  readonly group: readonly string[];
  readonly message: string;
}

export interface GeneratedOverride {
  readonly files: string[];
  readonly rules: Rules;
}

export const BANNED_IMPORT_PATHS: readonly RestrictedImportPath[] = [
  {
    name: "node:async_hooks",
    message:
      "AsyncLocalStorage is forbidden; use Context.Service / Context.Reference.",
  },
  {
    name: "async_hooks",
    message:
      "AsyncLocalStorage is forbidden; use Context.Service / Context.Reference.",
  },
  { name: "zod", message: "Use Effect Schema instead of zod." },
  {
    name: "axios",
    message: "Use HttpClient from effect/http instead of axios.",
  },
  {
    name: "undici",
    message: "Use HttpClient from effect/http instead of undici.",
  },
  {
    name: "node-fetch",
    message: "Use HttpClient from effect/http instead of node-fetch.",
  },
  { name: "got", message: "Use HttpClient from effect/http instead of got." },
  {
    name: "superagent",
    message: "Use HttpClient from effect/http instead of superagent.",
  },
];

export const BANNED_IMPORT_PATTERNS: readonly RestrictedImportPattern[] = [
  {
    group: ["node:async_hooks/**", "async_hooks/**"],
    message:
      "AsyncLocalStorage is forbidden; use Context.Service / Context.Reference.",
  },
  { group: ["zod/**"], message: "Use Effect Schema instead of zod." },
  {
    group: [
      "axios/**",
      "undici/**",
      "node-fetch/**",
      "got/**",
      "superagent/**",
    ],
    message:
      "Use HttpClient from effect/http instead of third-party HTTP clients.",
  },
];

export const SRC_BANNED_IMPORT_PATHS: readonly RestrictedImportPath[] = [
  ...BANNED_IMPORT_PATHS,
  { name: "bun:test", message: "Do not import bun:test inside src/." },
];

// Match only local relative and alias imports so a slice named e.g. `http` or
// `sql` never collides with third-party subpaths like `effect/http` or `effect/sql`.
function localFolderGlobs(dir: string): readonly string[] {
  const segment = dir.replace(/^src\//, "");
  return [
    `./${segment}`,
    `./${segment}/**`,
    `../${segment}`,
    `../${segment}/**`,
    `../**/${segment}`,
    `../**/${segment}/**`,
    `@/${segment}`,
    `@/${segment}/**`,
    `~/${segment}`,
    `~/${segment}/**`,
  ];
}

function publicEntrypointNegations(
  slice: ArchitectureSlicePolicy,
): readonly string[] {
  if (slice.public.includes("*")) {
    return [];
  }
  const segment = slice.dir.replace(/^src\//, "");
  const negations: string[] = [];

  for (const pub of slice.public) {
    const relFromSlice = pub.startsWith(`${slice.dir}/`)
      ? pub.slice(slice.dir.length + 1)
      : undefined;
    if (!relFromSlice) {
      continue;
    }
    const noExt = relFromSlice.replace(/\.(?:ts|tsx|mts)$/, "");
    const variants =
      noExt === "index"
        ? [`${segment}`, `${segment}/index`, `${segment}/${relFromSlice}`]
        : [`${segment}/${noExt}`, `${segment}/${relFromSlice}`];

    for (const variant of variants) {
      negations.push(
        `!./${variant}`,
        `!../${variant}`,
        `!../**/${variant}`,
        `!@/${variant}`,
        `!~/${variant}`,
      );
    }
  }

  return negations;
}

function banTargetsForSlice(
  sourceName: string,
  source: ArchitectureSlicePolicy,
  policy: ArchitecturePolicy,
): readonly RestrictedImportPattern[] {
  const layerRanks = new Map(
    policy.layers.map((layer, index) => [layer, index]),
  );
  const sourceRank = layerRanks.get(source.layer);
  if (sourceRank === undefined) {
    throw new Error(`Unknown layer "${source.layer}" on slice "${sourceName}"`);
  }

  const neighbours = new Set(source.neighbours);
  const patterns: RestrictedImportPattern[] = [];

  for (const [targetName, target] of Object.entries(policy.slices)) {
    if (targetName === sourceName) {
      continue;
    }
    const targetRank = layerRanks.get(target.layer);
    if (targetRank === undefined) {
      throw new Error(
        `Unknown layer "${target.layer}" on slice "${targetName}"`,
      );
    }

    if (targetRank > sourceRank) {
      patterns.push({
        group: localFolderGlobs(target.dir),
        message: `Slice "${sourceName}" (${source.layer}) must not import higher layer "${targetName}" (${target.layer}).`,
      });
      continue;
    }

    if (!neighbours.has(targetName)) {
      patterns.push({
        group: localFolderGlobs(target.dir),
        message: `Slice "${sourceName}" does not declare "${targetName}" in tests/architecture-policy.json neighbours.`,
      });
      continue;
    }

    if (!target.public.includes("*")) {
      patterns.push({
        group: [
          ...localFolderGlobs(target.dir),
          ...publicEntrypointNegations(target),
        ],
        message: `Slice "${sourceName}" may import "${targetName}" only via its declared public entrypoints (${target.public.join(", ")}).`,
      });
    }
  }

  return patterns;
}

export function domainSliceNames(
  policy: ArchitecturePolicy,
): readonly string[] {
  return Object.entries(policy.slices)
    .filter(([, slice]) => slice.layer === "slices")
    .map(([name]) => name);
}

const RUN_IMPORT = {
  name: "effect/Effect",
  importNames: [
    "runPromise",
    "runPromiseExit",
    "runSync",
    "runSyncExit",
    "runFork",
    "runCallback",
  ],
};

export function buildArchitectureOverrides(
  policy: ArchitecturePolicy,
): readonly GeneratedOverride[] {
  const overrides: GeneratedOverride[] = [];

  for (const [name, slice] of Object.entries(policy.slices)) {
    const platform = slice.layer === "app" || slice.layer === "transports";
    const patterns = [
      ...BANNED_IMPORT_PATTERNS,
      ...(platform
        ? []
        : [
            {
              group: [
                "node:*",
                "bun",
                "bun:*",
                "cloudflare:*",
                "@effect/platform-bun*",
                "@effect/platform-node*",
                "@cloudflare/*",
              ],
              message: "Keep platform dependencies in adapters and hosts.",
            },
          ]),
      ...banTargetsForSlice(name, slice, policy),
    ];
    const rules: Rules = {
      "eslint/no-restricted-imports": [
        "error",
        { paths: [...SRC_BANNED_IMPORT_PATHS, RUN_IMPORT], patterns },
      ],
    };

    if (slice.layer === "app") {
      rules["effecttsgo/strict-effect-provide"] = "off";
    }

    overrides.push({
      files: [`${slice.dir}/**/*.ts`],
      rules,
    });
  }

  if (policy.rootAllowed.length > 0) {
    const core = overrides.find((item) =>
      item.files.includes("src/core/**/*.ts"),
    );
    if (!core) throw new Error("Flat modules require a core policy");
    overrides.push({ files: [...policy.rootAllowed], rules: core.rules });
  }

  // Declared host bridges are the ONLY src/ files permitted to execute Effects.
  if (policy.hostBridges.length > 0) {
    overrides.push({
      files: [...policy.hostBridges],
      rules: {
        "effecttsgo/strict-effect-provide": "off",
        "effect-af/no-run-effect-outside-entrypoint": "off",
        "eslint/no-restricted-properties": "off",
      },
    });
  }

  return overrides;
}
