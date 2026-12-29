import { Effect, Schema } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import { managedRecipe, ManagedTestSetup } from "./managed-results.ts";
import { Origin } from "./release-origin.ts";

const { installationId, serviceId } = ManagedTestSetup.fields;
const Target = Schema.Struct({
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
  origin: Origin,
  domain: readiness,
  tls: readiness,
  bindings: Schema.Array(binding).check(Schema.isMaxLength(32)),
});
export const ManagedPreviewChoices = Schema.Struct({
  target: Target,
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

// A trusted host supplies the current managed setup and independent preview
// catalog under the same read fence. Only the binding selections are requests.
export const planManagedPreview = Effect.fn("hosts.planManagedPreview")(
  function* (current: unknown, trustedCatalog: unknown, overrides?: unknown) {
    const { setup, recipe } = yield* managedRecipe(current);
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
    const { target, origin, domain, tls, bindings } = catalog;
    const { pin } = setup.registration;
    const requested = choices?.bindings ?? [];
    const names = new Set(bindings.map((row) => row.variable));
    const selected = new Map(requested.map((row) => [row.variable, row.alias]));
    if (
      !sameTarget(target, {
        installationId: setup.installationId,
        serviceId: setup.serviceId,
        environment: "preview",
        pin,
      }) ||
      (choices && !sameTarget(target, choices.target)) ||
      names.size !== bindings.length ||
      selected.size !== requested.length ||
      requested.some((row) => !names.has(row.variable))
    )
      return yield* mismatch();

    const references = bindings.map((row) =>
      select(row, selected.get(row.variable)),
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
      origin,
      domain,
      tls,
      bindings: references,
    } as const;
  },
);
