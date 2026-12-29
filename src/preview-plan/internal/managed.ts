import { Effect, Schema } from "effect";

import { PlanError } from "../errors.ts";
import { Plan, Revision, ServiceRoot } from "../schemas.ts";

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

// A narrow subset of registry-qualified, digest-only runner references.
const image = Schema.String.check(
  Schema.isMaxLength(320),
  Schema.isPattern(
    /^[a-z0-9]+(?:[.-][a-z0-9]+)*\.[a-z]+(?:\/[a-z0-9]+(?:[._-][a-z0-9]+)*)+@sha256:[a-f0-9]{64}$/,
  ),
).pipe(Schema.brand("ManagedRunnerImage"));
const healthySeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 3600 }),
).pipe(Schema.brand("ManagedHealthySeconds"));
export const ManagedReportPath = Schema.String.check(
  Schema.isMaxLength(256),
  Schema.isPattern(
    /^(?:[a-zA-Z0-9_][a-zA-Z0-9_-]*\/)*[a-zA-Z0-9_][a-zA-Z0-9_-]*(?:\.[a-zA-Z0-9_-]+)+$/,
  ),
).pipe(Schema.brand("ManagedReportPath"));
const Check = Schema.Struct({
  command: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9-]{0,63}$/)).pipe(
    Schema.brand("ManagedCommandId"),
  ),
  report: Schema.NullOr(ManagedReportPath),
});
const Policy = Schema.Struct({
  required: Schema.Boolean,
  approved: Schema.Array(Check).check(Schema.isMaxLength(32)),
});
const target = { head: Revision, root: ServiceRoot };
export const ManagedCatalog = Schema.Struct({
  ...target,
  manager: Manager,
  confirmedOutput: Schema.optionalKey(Schema.Literal("dist")),
  images: Schema.Array(image).check(Schema.isMaxLength(32)),
  test: Policy,
  previewSmoke: Policy,
  healthySeconds,
});
export const ManagedChoices = Schema.Struct({
  ...target,
  image: Schema.optionalKey(image),
  test: Schema.optionalKey(Check),
  previewSmoke: Schema.optionalKey(Check),
  healthySeconds: Schema.optionalKey(healthySeconds),
});
const plannedCheck = Schema.Union([
  Schema.Struct({
    status: Schema.Literal("planned"),
    required: Schema.Boolean,
    ...Check.fields,
  }),
  Schema.Struct({
    status: Schema.Literal("skipped"),
    required: Schema.Literal(false),
    reason: Schema.Literals(["optional-unconfigured", "optional-unselected"]),
  }),
]);
const common = { advisory: Schema.Literal(true), ...target };
const Review = Schema.Struct({
  ...common,
  status: Schema.Literal("review"),
  reasons: Schema.Array(
    Schema.Union([
      PlanHint.fields.review.value,
      Schema.Literals([
        "package-only",
        "runner-image",
        "test",
        "preview-smoke",
      ]),
    ]),
  ).check(Schema.isMinLength(1)),
});
const Recipe = Schema.Struct({
  ...common,
  status: Schema.Literal("planned"),
  manager: Manager,
  image,
  steps: Schema.Tuple([
    Schema.Struct({ step: Schema.Literal("test"), check: plannedCheck }),
    Schema.Struct({
      step: Schema.Literal("build"),
      script: Schema.Literal("build"),
      output: Schema.Literal("dist"),
    }),
    Schema.Literal("isolated-preview"),
    Schema.Struct({
      step: Schema.Literal("preview-smoke"),
      check: plannedCheck,
    }),
    Schema.Literal("independent-approval"),
    Schema.Literal("identity"),
    Schema.Literal("integrity"),
    Schema.Literal("migration-safety"),
    Schema.Struct({ step: Schema.Literal("readiness"), healthySeconds }),
    Schema.Literal("switch-traffic"),
    Schema.Literal("verify-live"),
  ]),
});
export const ManagedRecipe = Schema.Union([Review, Recipe]);

const sameCheck = Schema.toEquivalence(Check);
function approved(
  policy: typeof Policy.Type,
  choice: typeof Check.Type | undefined,
) {
  return !choice || policy.approved.some((entry) => sameCheck(entry, choice));
}
function allowed(
  catalog: typeof ManagedCatalog.Type,
  choices: typeof ManagedChoices.Type,
) {
  return (
    choices.head === catalog.head &&
    choices.root === catalog.root &&
    (!choices.image || catalog.images.includes(choices.image)) &&
    (!choices.healthySeconds ||
      choices.healthySeconds >= catalog.healthySeconds) &&
    approved(catalog.test, choices.test) &&
    approved(catalog.previewSmoke, choices.previewSmoke)
  );
}

function planCheck(
  policy: typeof Policy.Type,
  choice: typeof Check.Type | undefined,
  source: "test-script" | "no-script" | "preview-smoke",
): typeof plannedCheck.Type | undefined {
  const check =
    choice ?? (source === "no-script" ? undefined : policy.approved[0]);
  if (check) return { status: "planned", required: policy.required, ...check };
  if (policy.required || source === "test-script") return;
  return {
    status: "skipped",
    required: false,
    reason: policy.approved.length
      ? "optional-unselected"
      : "optional-unconfigured",
  };
}

function setupIssues(
  row: (typeof DetectedPlan.Type.services)[number],
  manager: typeof Manager.Type,
) {
  const { setup } = row;
  const reasons = new Set<(typeof Review.Type.reasons)[number]>(setup.review);

  if (setup.framework !== "vite") reasons.add("framework");
  if (setup.manager !== manager) reasons.add("package-manager");
  if (!setup.build) reasons.add("build-script");
  if (setup.defaultOutput !== "dist") reasons.add("output");
  return reasons;
}

const input = Schema.Struct({
  discovery: DetectedPlan,
  catalog: ManagedCatalog,
  choices: Schema.optionalKey(ManagedChoices),
});
const mismatch = () => PlanError.make({ phase: "mismatch" });

// The local reader can check an already decoded selection without reading
// the private test journal or starting a planning operation.
export function managedSelection(
  discovery: typeof DetectedPlan.Type,
  catalog: typeof ManagedCatalog.Type,
  choices: typeof ManagedChoices.Type | undefined,
) {
  const { root, head } = catalog;
  const rows = discovery.services.filter((row) => row.root === root);
  const [row] = rows;
  const selected: typeof ManagedChoices.Type = choices ?? { root, head };
  if (
    !row ||
    rows.length !== 1 ||
    discovery.head !== head ||
    !allowed(catalog, selected)
  )
    return;

  return { row, selected };
}

/** The host supplies current service policy independently of discovery and
 * requested overrides. No command bodies, execution or release decisions. */
export const planManaged = Effect.fn("preview-plan.managed")(function* (
  detected: unknown,
  trustedCatalog: unknown,
  overrides?: unknown,
) {
  const { discovery, catalog, choices } = yield* Schema.decodeUnknownEffect(
    input,
  )(
    {
      discovery: detected,
      catalog: trustedCatalog,
      ...(overrides === undefined ? {} : { choices: overrides }),
    },
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
  const selection = managedSelection(discovery, catalog, choices);
  if (!selection) return yield* mismatch();
  const { row, selected } = selection;
  return recipe(row, catalog, selected);
});

function discoveryHold(
  row: (typeof DetectedPlan.Type.services)[number],
): typeof Review.Type.reasons | undefined {
  if (row.action === "review") return ["root-changed"];
  if (row.kind !== "package") return ["package-only"];
  return row.setup.review.some(
    (reason) =>
      reason === "package-limit" ||
      reason === "package-unreadable" ||
      reason === "package-invalid",
  )
    ? row.setup.review
    : undefined;
}

function recipe(
  row: (typeof DetectedPlan.Type.services)[number],
  catalog: typeof ManagedCatalog.Type,
  selected: typeof ManagedChoices.Type,
) {
  const context = {
    advisory: true,
    root: catalog.root,
    head: catalog.head,
  } as const;
  const held = discoveryHold(row);
  if (held) return Review.make({ ...context, status: "review", reasons: held });
  const runner = selected.image ?? catalog.images[0];
  const test = planCheck(
    catalog.test,
    selected.test,
    row.setup.test ? "test-script" : "no-script",
  );
  const smoke = planCheck(
    catalog.previewSmoke,
    selected.previewSmoke,
    "preview-smoke",
  );
  const reasons = setupIssues(row, catalog.manager);
  if (!row.setup.test && test) reasons.delete("test-script");
  if (!catalog.confirmedOutput) reasons.add("output");
  if (!runner) reasons.add("runner-image");
  if (!test) reasons.add("test");
  if (!smoke) reasons.add("preview-smoke");
  if (!runner || !test || !smoke || reasons.size)
    return Review.make({ ...context, status: "review", reasons: [...reasons] });
  return Recipe.make({
    ...context,
    status: "planned",
    manager: catalog.manager,
    image: runner,
    steps: [
      { step: "test", check: test },
      { step: "build", script: "build", output: "dist" },
      "isolated-preview",
      { step: "preview-smoke", check: smoke },
      "independent-approval",
      "identity",
      "integrity",
      "migration-safety",
      {
        step: "readiness",
        healthySeconds: selected.healthySeconds ?? catalog.healthySeconds,
      },
      "switch-traffic",
      "verify-live",
    ],
  });
}
