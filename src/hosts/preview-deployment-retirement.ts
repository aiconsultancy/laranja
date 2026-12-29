import { Effect, Schema } from "effect";

import {
  assessBackendRetirement,
  distinctRetirementIds,
  PreviewDeploymentId as deploymentId,
  RetirementError,
  RetirementRegistration,
  RetirementTrace,
} from "./preview-retirement.ts";
import { RevocationTrial } from "./preview-revocation.ts";

const { context, retired, routes } = RevocationTrial.fields;
const { candidateId, previewId, backend, generation, origin } = retired.fields;
const { at } = RetirementTrace.fields.ownership.fields;
const binding = Schema.Struct({
  candidateId,
  route: routes.value,
  deploymentId,
});
const maxOrigins = 64;
const history = Schema.NonEmptyArray(binding).check(
  Schema.isMaxLength(maxOrigins),
);
const active = Schema.Struct({
  candidateId,
  previewId,
  backend,
  generation,
  origin,
  deploymentId,
  deploymentOrigin: origin,
});

export const DeploymentRegistration = Schema.Struct({
  backend: RetirementRegistration,
  retired: history,
  sibling: active,
  replacement: active,
});

// A denied request says nothing about whether an origin remains bound.
// A conclusive lookup must cover both the Deployment ID and the hostname.
const absent = Schema.Literal("verified-absent");
const lookup = {
  at,
  context,
  previewId,
  preview: absent,
  results: Schema.NonEmptyArray(
    Schema.Struct({
      queried: binding,
      deployment: absent,
      origin: Schema.Literals(["verified-vacant", "verified-rebound"]),
    }),
  ).check(Schema.isMaxLength(maxOrigins)),
};
export const DeploymentTrace = Schema.Struct({
  backend: RetirementTrace,
  ownership: Schema.Struct({ at, context, retired: history, sibling: active }),
  vacancy: Schema.Struct(lookup),
  retained: Schema.Struct({ ...lookup, sibling: active, replacement: active }),
});

type Registration = typeof DeploymentRegistration.Type;
type Trace = typeof DeploymentTrace.Type;
const strict = { onExcessProperty: "error" } as const;
const refuse = (reason: RetirementError["reason"]) =>
  RetirementError.make({ reason });
const sameRoute = Schema.toEquivalence(routes.value);
const sameBinding = Schema.toEquivalence(binding);
const sameHistory = Schema.toEquivalence(history);
const sameActive = Schema.toEquivalence(active);
const sameContext = Schema.toEquivalence(context);

function registered({ backend, retired, sibling, replacement }: Registration) {
  const { trial, inventory } = backend;
  const deployments = retired.filter(
    ({ route }) => route.kind === "deployment",
  );
  const byGeneration = new Map(
    deployments.map(({ route, deploymentId }) => [
      route.generation,
      deploymentId,
    ]),
  );
  // One deployment per retiring generation. The stable name and each
  // alternate refer to the deployment of their registered generation.
  if (
    retired.length !== trial.routes.length ||
    deployments.length !== trial.retired.generation + 1 ||
    !retired.every((entry, index) => {
      const expected = trial.routes[index];
      return (
        expected &&
        sameRoute(entry.route, expected) &&
        entry.candidateId === trial.retired.candidateId &&
        entry.deploymentId === byGeneration.get(entry.route.generation)
      );
    })
  )
    return false;

  for (const [entry, allocation, stable] of [
    [sibling, inventory.sibling, trial.sibling.origin],
    [replacement, inventory.replacement, trial.retired.origin],
  ] as const) {
    if (
      entry.candidateId !== allocation.candidateId ||
      entry.generation !== allocation.generation ||
      entry.previewId !== allocation.previewId ||
      entry.backend !== allocation.resources.backend ||
      entry.origin !== stable
    )
      return false;
  }
  const origins = [
    trial.apiOrigin,
    sibling.origin,
    sibling.deploymentOrigin,
    replacement.deploymentOrigin,
    ...trial.routes.map((route) => route.origin),
  ];
  return (
    new Set(origins).size === origins.length &&
    distinctRetirementIds(inventory, [
      sibling.deploymentId,
      replacement.deploymentId,
      ...byGeneration.values(),
    ])
  );
}

function removed(
  { backend: { trial }, retired }: Registration,
  snapshot: Trace["vacancy"],
  rebound: typeof origin.Type | null,
) {
  return (
    sameContext(trial.context, snapshot.context) &&
    snapshot.previewId === trial.retired.previewId &&
    snapshot.results.length === retired.length &&
    snapshot.results.every(({ queried, origin }, index) => {
      const expected = retired[index];
      if (!expected || !sameBinding(expected, queried)) return false;
      return (
        origin ===
        (expected.route.origin === rebound
          ? "verified-rebound"
          : "verified-vacant")
      );
    })
  );
}

function reconciled(
  registration: Registration,
  { ownership, vacancy, retained }: Trace,
) {
  return (
    sameContext(registration.backend.trial.context, ownership.context) &&
    sameHistory(registration.retired, ownership.retired) &&
    sameActive(registration.sibling, ownership.sibling) &&
    removed(registration, vacancy, null) &&
    sameActive(registration.sibling, retained.sibling) &&
    sameActive(registration.replacement, retained.replacement) &&
    removed(registration, retained, registration.replacement.origin)
  );
}

function ordered({ backend, ownership, vacancy, retained }: Trace) {
  const { revocation } = backend;
  return (
    revocation.beforeRemoval.completedAt < ownership.at &&
    ownership.at < revocation.removal.at &&
    revocation.absence.at < vacancy.at &&
    vacancy.at < revocation.replacement.at &&
    backend.retained.at < retained.at &&
    retained.at < backend.surviving.startedAt
  );
}

// Read-only comparison. Require the complete denial and backend checks,
// including the original session's final sibling GET after this inventory.
export const assessDeploymentRetirement = Effect.fn(
  "preview.assessDeploymentRetirement",
)(function* (registration: unknown, evidence: unknown) {
  const source = yield* Schema.decodeUnknownEffect(DeploymentRegistration)(
    registration,
    strict,
  ).pipe(Effect.mapError(() => refuse("registration")));
  const trace = yield* Schema.decodeUnknownEffect(DeploymentTrace)(
    evidence,
    strict,
  ).pipe(Effect.mapError(() => refuse("evidence")));
  if (!registered(source)) return yield* refuse("registration");
  if (!reconciled(source, trace)) return yield* refuse("ownership");
  if (!ordered(trace)) return yield* refuse("timing");
  return yield* assessBackendRetirement(source.backend, trace.backend);
});
