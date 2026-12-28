import { Effect, Option, Schema } from "effect";

import {
  type GitRef,
  Plan,
  PlanError,
  RepositoryPath,
  Snapshots,
  plan,
  type Snapshot,
} from "../preview-plan/index.ts";
import { readAsset } from "./git.ts";

const Manager = Schema.Literals(["bun", "npm", "pnpm", "yarn"]);
const PlanHint = Schema.Struct({
  framework: Schema.NullOr(Schema.Literals(["static", "worker", "vite"])),
  manager: Schema.NullOr(Manager),
  build: Schema.NullOr(Schema.Literal("build")),
  test: Schema.NullOr(Schema.Literal("test")),
  defaultOutput: Schema.NullOr(Schema.Literals([".", "dist"])),
  review: Schema.Array(
    Schema.Literals([
      "root-changed",
      "worker-bindings",
      "package-limit",
      "package-unreadable",
      "package-invalid",
      "package-manager",
      "framework",
      "build-script",
      "test-script",
      "output",
    ]),
  ),
});
export const DetectedPlan = Schema.Struct({
  ...Plan.fields,
  services: Schema.Array(
    Schema.Struct({
      ...Plan.fields.services.value.fields,
      setup: PlanHint,
    }),
  ),
});
type Row = Plan["services"][number];
type Hint = typeof PlanHint.Type;
type Review = Hint["review"][number];
const empty = (reason: Review): Hint => ({
  framework: null,
  manager: null,
  build: null,
  test: null,
  defaultOutput: null,
  review: [reason],
});

// Read only these fields. Never expose a manifest, command body or dependency
// value to a client. Script names are suggestions, not executable job input.
const optionalText = Schema.optionalKey(Schema.String);
const dependencies = Schema.optionalKey(Schema.Struct({ vite: optionalText }));
const manifest = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      packageManager: optionalText,
      scripts: Schema.optionalKey(
        Schema.Struct({ build: optionalText, test: optionalText }),
      ),
      dependencies,
      devDependencies: dependencies,
    }),
  ),
);
const locks = [
  ["bun.lock", "bun"],
  ["bun.lockb", "bun"],
  ["package-lock.json", "npm"],
  ["pnpm-lock.yaml", "pnpm"],
  ["yarn.lock", "yarn"],
] as const;

function packageManager(
  head: Snapshot,
  prefix: string,
  declared: string | undefined,
) {
  const managers = new Set<typeof Manager.Type>();
  for (const root of new Set(["", prefix])) {
    for (const [file, name] of locks) {
      const match = head.files.get(RepositoryPath.make(root + file));
      if (!match) continue;
      if (!match.regular) return null;
      managers.add(name);
    }
  }
  if (managers.size !== 1) return null;
  const [manager] = managers;
  if (
    !manager ||
    (declared !== undefined &&
      (!declared.startsWith(manager + "@") ||
        !/^[a-z]+@[^@\s]+$/.test(declared)))
  )
    return null;
  return manager;
}

const inspect = Effect.fnUntraced(function* (
  head: Snapshot,
  row: Row,
  withinBudget: boolean,
) {
  if (row.action === "review") return empty("root-changed");
  if (row.kind === "static")
    return {
      ...empty("test-script"),
      framework: "static",
      defaultOutput: ".",
    } satisfies Hint;
  if (row.kind === "worker")
    return { ...empty("worker-bindings"), framework: "worker" } satisfies Hint;
  if (!withinBudget) return empty("package-limit");
  const prefix = row.root === "." ? "" : row.root + "/";
  const file = head.files.get(RepositoryPath.make(prefix + "package.json"));
  if (!file?.regular) return empty("package-unreadable");
  const content = yield* readAsset(file.entryIdentity).pipe(Effect.option);
  if (Option.isNone(content)) return empty("package-unreadable");
  if (content.value.length > 65536) return empty("package-invalid");
  const decoded = yield* Effect.try({
    try: () =>
      manifest(new TextDecoder("utf-8", { fatal: true }).decode(content.value)),
    catch: () => PlanError.make({ phase: "tree" }),
  }).pipe(Effect.orElseSucceed(() => Option.none()));
  if (Option.isNone(decoded)) return empty("package-invalid");
  return packageHint(head, prefix, decoded.value);
});

function packageHint(
  head: Snapshot,
  prefix: string,
  pkg: Option.Option.Value<ReturnType<typeof manifest>>,
): Hint {
  const manager = packageManager(head, prefix, pkg.packageManager);
  const vite = [pkg.dependencies, pkg.devDependencies].some((deps) =>
    deps?.vite?.trim(),
  );
  const build = pkg.scripts?.build?.trim() ? "build" : null;
  const test = pkg.scripts?.test?.trim() ? "test" : null;
  const defaultOutput =
    vite && pkg.scripts?.build === "vite build" ? "dist" : null;
  const result = {
    framework: vite ? "vite" : null,
    manager,
    build,
    test,
    defaultOutput,
  } satisfies Omit<Hint, "review">;
  return { ...result, review: missing(result) };
}

function missing({
  manager,
  framework,
  build,
  test,
  defaultOutput,
}: Omit<Hint, "review">) {
  const review: Review[] = [];
  if (!manager) review.push("package-manager");
  if (!framework) review.push("framework");
  if (!build) review.push("build-script");
  if (!test) review.push("test-script");
  if (!defaultOutput) review.push("output");
  return review;
}

// Resolve HEAD once. Even when the branch moves during discovery the planner
// and each manifest read refer to the same committed tree.
export const detectPlan = Effect.fn("cli.detectPlan")(function* (
  base: typeof GitRef.Type | undefined,
) {
  const source = yield* Snapshots;
  const head = yield* source.head;
  const result = yield* plan(base).pipe(
    Effect.provideService(Snapshots, {
      head: Effect.succeed(head),
      base: source.base,
    }),
  );
  let packages = 0;
  const services = yield* Effect.forEach(
    result.services,
    Effect.fnUntraced(function* (row) {
      if (row.kind === "package" && row.action !== "review") packages++;
      const setup = yield* inspect(head, row, packages <= 16);
      return { ...row, setup };
    }),
    { concurrency: 1 },
  );
  return DetectedPlan.make({ ...result, services });
});
