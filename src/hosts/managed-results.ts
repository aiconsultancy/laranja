import { Context, Effect, Schema } from "effect";

import {
  type CandidatePin,
  DetectedPlan,
  InputRegistration,
  ManagedCatalog,
  ManagedChoices,
  type ManagedRecipe,
  PlanError,
  Revision,
  ServiceRoot,
  SourceAlias,
  planInputs,
  planManaged,
  validRegistration,
} from "../preview-plan/index.ts";
import { Scope } from "./diagnostic-contract.ts";
import { hash } from "./import-site.ts";

const digest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/));
const { provider, connectionId, repositoryId, scope } = SourceAlias.fields;
const service = {
  installationId: Schema.String.check(
    Schema.isPattern(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,127}$/),
  ).pipe(Schema.brand("ManagedInstallationId")),
  serviceId: Scope.fields.serviceId,
};
const fingerprint = digest.pipe(Schema.brand("ManagedTestFingerprint"));
const Key = Schema.Struct({
  ...service,
  scope,
  provider,
  connectionId,
  repositoryId,
  root: ServiceRoot,
  fingerprint,
});

// The immutable execution inputs are resolved by the trusted host. A command
// ID alone does not pin the job body, arguments or invocation environment.
export const ManagedExecution = Schema.Struct({
  command: ManagedCatalog.fields.test.fields.approved.value.fields.command,
  image: ManagedCatalog.fields.images.value,
  commandDigest: digest.pipe(Schema.brand("ManagedCommandDigest")),
  toolchainDigest: digest.pipe(Schema.brand("ManagedToolchainDigest")),
  runnerDigest: digest.pipe(Schema.brand("ManagedRunnerDigest")),
  policyDigest: digest.pipe(Schema.brand("ManagedPolicyDigest")),
  trustDigest: digest.pipe(Schema.brand("ManagedTrustDigest")),
});
export const ManagedTestSetup = Schema.Struct({
  ...service,
  registration: InputRegistration,
  discovery: DetectedPlan,
  catalog: ManagedCatalog,
  choices: Schema.optionalKey(ManagedChoices),
  execution: Schema.optionalKey(ManagedExecution),
});

export const ManagedTestResult = Schema.Struct({
  key: Key,
  head: Revision,
  result: Schema.Literals(["passed", "failed"]),
  durationMs: Schema.Natural.check(
    Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
  ).pipe(Schema.brand("ManagedTestDurationMs")),
});

// No candidate-supplied receipt or trust flag. The host checks completeness,
// current pin, grants and provenance, and returns null for no eligible result.
// The current pin is for admission only. It never partitions the result key.
export class ManagedTestHost extends Context.Service<
  ManagedTestHost,
  {
    readonly current: Effect.Effect<unknown, PlanError>;
    readonly read: Parameters<typeof planInputs>[1];
    readonly lookupVerified: (
      key: typeof Key.Type,
      currentPin: typeof CandidatePin.Type,
    ) => Effect.Effect<unknown, PlanError>;
  }
>()("laranja/hosts/ManagedTestHost") {}

const strict = { onExcessProperty: "error" } as const;
const mismatch = () => PlanError.make({ phase: "mismatch" });
const invalid = () => PlanError.make({ phase: "evidence" });
const sameKey = Schema.toEquivalence(Key);

// planInputs sorts repositories, registered paths and files. Include after
// identities (mode, kind and object) and explicit tombstones. The job cannot
// depend on the PR number, ref, revision labels or historical file contents.
function committed(inputs: Effect.Success<ReturnType<typeof planInputs>>) {
  return inputs.contributions.map(({ source, paths, files }) => [
    source.provider,
    source.connectionId,
    source.repositoryId,
    paths,
    files.map(({ path, after }) => [path, after]),
  ]);
}

// The preview setup advisory shares these checks without reading source
// trees, preparing a test or changing its reuse key.
export const managedRecipe = Effect.fnUntraced(function* (
  setup: typeof ManagedTestSetup.Type,
) {
  const { registration, discovery, catalog, choices } = setup;
  const recipe = yield* planManaged(discovery, catalog, choices);
  const { pin } = registration;
  if (
    !validRegistration(registration) ||
    !pin.source ||
    pin.base !== discovery.base ||
    pin.revision !== recipe.head ||
    pin.root !== recipe.root
  )
    return yield* mismatch();
  return { recipe, source: pin.source };
});

// A held or explicitly skipped check has history without an execution.
export function compatibleExecution(
  recipe: typeof ManagedRecipe.Type,
  execution: typeof ManagedExecution.Type | undefined,
) {
  if (recipe.status === "review") return true;
  const { check } = recipe.steps[0];
  return (
    check.status === "skipped" ||
    (execution !== undefined &&
      execution.command === check.command &&
      execution.image === recipe.image)
  );
}

export const prepareManagedPlan = Effect.fnUntraced(function* (
  host: Pick<typeof ManagedTestHost.Service, "current" | "read">,
) {
  const setup = yield* Schema.decodeUnknownEffect(ManagedTestSetup)(
    yield* host.current,
    strict,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
  const { recipe, source } = yield* managedRecipe(setup);
  const { registration, execution, installationId, serviceId } = setup;
  const { root, head } = recipe;
  if (recipe.status === "review") return { ...recipe, setup };
  const { check } = recipe.steps[0];
  const target = { advisory: true, root, head } as const;
  if (check.status === "skipped") return { ...target, ...check, setup };
  if (!execution || !compatibleExecution(recipe, execution))
    return yield* mismatch();

  const inputs = yield* planInputs(registration, host.read);
  const { provider, connectionId, repositoryId, scope } = source;
  // Versioned tuple order is independent of property insertion order.
  const bytes = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )([
    "laranja/managed-test/v1",
    installationId,
    scope.organizationId,
    scope.projectId,
    serviceId,
    provider,
    connectionId,
    repositoryId,
    root,
    committed(inputs),
    recipe.manager,
    recipe.image,
    check.command,
    check.report,
    check.required,
    execution.commandDigest,
    execution.toolchainDigest,
    execution.runnerDigest,
    execution.policyDigest,
    execution.trustDigest,
  ]).pipe(Effect.mapError(invalid));
  const key = Key.make({
    installationId,
    serviceId,
    scope,
    provider,
    connectionId,
    repositoryId,
    root,
    fingerprint: fingerprint.make(hash(bytes)),
  });
  return {
    ...target,
    key,
    report: check.report,
    required: check.required,
    status: "needed",
    setup,
  } as const;
});

// Keep the trusted setup private for review and skipped advisory replies.
export const prepareManagedTest = Effect.fnUntraced(function* (
  host: Pick<typeof ManagedTestHost.Service, "current" | "read">,
) {
  const planned = yield* prepareManagedPlan(host);
  if (planned.status === "needed") return planned;
  const { setup: _, ...advice } = planned;
  return advice;
});

export const selectManagedTest = Effect.gen(function* () {
  const host = yield* ManagedTestHost;
  const planned = yield* prepareManagedTest(host);
  if (planned.status !== "needed") return planned;
  const { setup, report, ...target } = planned;
  // This summary-only lookup cannot authenticate report bytes. Require
  // the reservation host to verify the original run and digest.
  if (report !== null) return { ...target, report };
  const { key } = target;
  const result = yield* Schema.decodeUnknownEffect(
    Schema.NullOr(ManagedTestResult),
  )(yield* host.lookupVerified(key, setup.registration.pin), strict).pipe(
    Effect.mapError(invalid),
  );
  if (!result) return target;
  if (!sameKey(key, result.key)) return yield* invalid();
  return {
    ...target,
    result: result.result,
    status: "reused",
    origin: result,
  } as const;
});
