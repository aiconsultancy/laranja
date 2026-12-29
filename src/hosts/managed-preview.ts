import { Effect, Schema, Struct } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import { EnvironmentInput } from "./environment-contract.ts";
import { managedRecipe, ManagedTestSetup } from "./managed-results.ts";
import { Origin } from "./release-origin.ts";

const PreviewSetup = ManagedTestSetup.mapFields(Struct.omit(["choices"]));
const { installationId, serviceId } = ManagedTestSetup.fields;
export const ManagedPreview = Schema.Struct({
  operation: EnvironmentInput.fields.operation,
  origin: Origin,
});
const Target = Schema.Struct({
  ...ManagedPreview.fields,
  installationId,
  serviceId,
  environment: Schema.Literal("preview"),
  pin: CandidatePin,
});
const variable = Schema.String.check(
  Schema.isPattern(/^(?!VITE_)[A-Z][A-Z0-9_]{0,62}$/),
).pipe(Schema.brand("ManagedPreviewVariable"));
// Public random identifiers only. No provider paths, tokens or credential hashes.
const alias = Schema.String.check(Schema.isPattern(/^ref-[a-f0-9]{32}$/)).pipe(
  Schema.brand("ManagedPreviewAlias"),
);
const choice = Schema.Struct({ variable, alias });
const binding = Schema.Struct({
  variable,
  defaultAlias: Schema.NullOr(alias),
  allowed: Schema.Array(
    Schema.Struct({ alias, enabled: Schema.Boolean }),
  ).check(
    Schema.isMaxLength(32),
    Schema.makeFilter(
      (rows) => new Set(rows.map((row) => row.alias)).size === rows.length,
    ),
  ),
});
const readiness = Schema.Literals(["ready", "pending", "failed", "unknown"]);
export const ManagedPreviewCatalog = Schema.Struct({
  target: Target,
  domain: readiness,
  tls: readiness,
  bindings: Schema.Array(binding).check(Schema.isMaxLength(32)),
});
export const ManagedPreviewChoices = Schema.Struct({
  target: Target,
  recipe: ManagedTestSetup.fields.choices,
  bindings: Schema.Array(choice).check(Schema.isMaxLength(32)),
});

const sameTarget = Schema.toEquivalence(Target);
const strict = { onExcessProperty: "error" } as const;
const mismatch = () => PlanError.make({ phase: "mismatch" });

function select(
  row: typeof binding.Type,
  override: typeof alias.Type | undefined,
) {
  const selected = override ?? row.defaultAlias;
  const context = {
    variable: row.variable,
    source: override ? "override" : "default",
  } as const;
  const entry = row.allowed.find((item) => item.alias === selected);
  if (!entry) return { ...context, status: "missing" } as const;
  if (!entry.enabled) return { ...context, status: "disabled" } as const;
  return { ...context, status: "selected", alias: entry.alias } as const;
}

const resolveBindings = Effect.fnUntraced(function* (
  bindings: typeof ManagedPreviewCatalog.Type.bindings,
  requested: typeof ManagedPreviewChoices.Type.bindings,
) {
  const names = new Set(bindings.map((row) => row.variable));
  const selected = new Map(requested.map((row) => [row.variable, row.alias]));
  if (
    names.size !== bindings.length ||
    selected.size !== requested.length ||
    requested.some((row) => !names.has(row.variable))
  )
    return yield* mismatch();

  return bindings.map((row) => select(row, selected.get(row.variable)));
});

// The operator reserves a fresh operation for each preview. Read its origin,
// current candidate and catalog together. Overrides may only echo the target.
export const planManagedPreview = Effect.fn("hosts.planManagedPreview")(
  function* (
    current: unknown,
    reserved: unknown,
    trustedCatalog: unknown,
    overrides?: unknown,
  ) {
    const setup = yield* Schema.decodeUnknownEffect(PreviewSetup)(
      current,
      strict,
    ).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
    const preview = yield* Schema.decodeUnknownEffect(ManagedPreview)(
      reserved,
      strict,
    ).pipe(Effect.mapError(() => PlanError.make({ phase: "evidence" })));
    const catalog = yield* Schema.decodeUnknownEffect(ManagedPreviewCatalog)(
      trustedCatalog,
      strict,
    ).pipe(Effect.mapError(() => PlanError.make({ phase: "evidence" })));
    const choices =
      overrides === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(ManagedPreviewChoices)(
            overrides,
            strict,
          ).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
    const { target, domain, tls, bindings } = catalog;
    const { pin } = setup.registration;
    if (
      !sameTarget(target, {
        ...preview,
        installationId: setup.installationId,
        serviceId: setup.serviceId,
        environment: "preview",
        pin,
      }) ||
      (choices && !sameTarget(target, choices.target))
    )
      return yield* mismatch();
    const references = yield* resolveBindings(
      bindings,
      choices?.bindings ?? [],
    );
    const { recipe } = yield* managedRecipe(
      choices?.recipe ? { ...setup, choices: choices.recipe } : setup,
    );
    const review =
      recipe.status === "review" ||
      domain !== "ready" ||
      tls !== "ready" ||
      references.some((ref) => ref.status !== "selected");
    // Do not return proposal text, source refs, raw choices or the option catalog.
    return {
      advisory: true,
      status: review ? "review" : "planned",
      installationId: target.installationId,
      serviceId: target.serviceId,
      environment: target.environment,
      scope: pin.scope,
      changeId: pin.changeId,
      version: pin.version,
      proposalDigest: pin.proposalDigest,
      candidateId: pin.candidateId,
      generation: pin.generation,
      base: pin.base,
      head: recipe.head,
      recipeIssues: recipe.status === "review" ? recipe.reasons : [],
      ...preview,
      domain,
      tls,
      bindings: references,
    } as const;
  },
);
