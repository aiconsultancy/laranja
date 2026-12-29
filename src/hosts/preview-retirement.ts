import { Clock, Effect, Schema } from "effect";

import {
  assessPreviewRevocation,
  RevocationTrace,
  RevocationTrial,
} from "./preview-revocation.ts";

const { context, retired } = RevocationTrial.fields;
const { candidateId, generation, previewId, backend, storeId } = retired.fields;
const { surviving } = RevocationTrace.fields;
const at = surviving.fields.completedAt;
const id = Schema.String.check(Schema.isPattern(/^[a-z0-9][a-z0-9_-]{0,127}$/));
export const PreviewDeploymentId = id.pipe(
  Schema.brand("WorkerPreviewDeploymentId"),
);
const destination = Schema.Struct({
  context,
  cluster: id.pipe(Schema.brand("PreviewClusterId")),
  tunnel: id.pipe(Schema.brand("PreviewTunnelId")),
  databaseServer: id.pipe(Schema.brand("PreviewDatabaseServerId")),
});

// One isolated backend per preview. Provider IDs identify individual
// resources. The namespace name requires a separate check for recreation.
const uid = Schema.String.check(
  Schema.isPattern(
    /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/,
  ),
);
const resources = Schema.Struct({
  namespace: Schema.String.check(
    Schema.isPattern(/^preview-[a-z0-9](?:[a-z0-9-]{0,53}[a-z0-9])?$/),
  ).pipe(Schema.brand("PreviewNamespaceName")),
  namespaceUid: uid.pipe(Schema.brand("PreviewNamespaceUid")),
  workload: uid.pipe(Schema.brand("PreviewWorkloadUid")),
  volume: uid.pipe(Schema.brand("PreviewVolumeUid")),
  runner: uid.pipe(Schema.brand("PreviewRunnerUid")),
  secret: uid.pipe(Schema.brand("PreviewSecretUid")),
  backend,
  vpcService: id.pipe(Schema.brand("PreviewVpcServiceId")),
  tunnelRoute: id.pipe(Schema.brand("PreviewTunnelRouteId")),
  storeId,
  databaseRole: id.pipe(Schema.brand("PreviewDatabaseRoleId")),
  credential: id.pipe(Schema.brand("PreviewCredentialId")),
});
const allocation = Schema.Struct({
  candidateId,
  generation,
  previewId,
  resources,
});
const retained = Schema.Struct({
  destination,
  sibling: allocation,
  replacement: allocation,
});
const inventory = Schema.Struct({ ...retained.fields, retired: allocation });
export const RetirementRegistration = Schema.Struct({
  trial: RevocationTrial,
  inventory,
});

// The trusted observer checks each exact key, including both namespace
// lookups. A provider error, empty list or deletion receipt is inconclusive.
const absent = Schema.Literal("verified-absent");
const results = Schema.Struct({
  namespace: absent,
  namespaceUid: absent,
  workload: absent,
  volume: absent,
  runner: absent,
  secret: absent,
  backend: absent,
  vpcService: absent,
  tunnelRoute: absent,
  storeId: absent,
  databaseRole: absent,
  credential: absent,
} satisfies Record<keyof typeof resources.Type, typeof absent>);
export const RetirementTrace = Schema.Struct({
  revocation: RevocationTrace,
  ownership: Schema.Struct({ at, present: inventory }),
  absence: Schema.Struct({ at, destination, queried: allocation, results }),
  retained: Schema.Struct({ at, present: retained }),
  surviving,
});

export class RetirementError extends Schema.TaggedError<RetirementError>()(
  "RetirementError",
  {
    reason: Schema.Literals([
      "registration",
      "evidence",
      "revocation",
      "ownership",
      "sibling",
      "timing",
    ]),
  },
) {}
const refuse = (reason: RetirementError["reason"]) =>
  RetirementError.make({ reason });
const strict = { onExcessProperty: "error" } as const;
const sameContext = Schema.toEquivalence(context);
const sameInventory = Schema.toEquivalence(inventory);
const sameDestination = Schema.toEquivalence(destination);
const sameAllocation = Schema.toEquivalence(allocation);
const sameRead = Schema.toEquivalence(surviving);
type Inventory = typeof inventory.Type;
type Trace = typeof RetirementTrace.Type;

function matches(
  entry: typeof allocation.Type,
  stack: Pick<typeof retired.Type, "previewId" | "backend" | "storeId">,
) {
  return (
    entry.previewId === stack.previewId &&
    entry.resources.backend === stack.backend &&
    entry.resources.storeId === stack.storeId
  );
}

function isolated(
  { trial, inventory }: typeof RetirementRegistration.Type,
  trace: Trace,
) {
  if (!sameContext(inventory.destination.context, trial.context)) return false;
  const { retired, replacement } = inventory;
  if (
    replacement.candidateId !== retired.candidateId ||
    replacement.generation <= retired.generation ||
    !matches(replacement, trace.revocation.replacement)
  )
    return false;
  for (const key of ["retired", "sibling"] as const) {
    const expected = trial[key];
    const actual = inventory[key];
    if (
      !matches(actual, expected) ||
      actual.candidateId !== expected.candidateId ||
      actual.generation !== expected.generation
    )
      return false;
  }
  return distinctRetirementIds(inventory, []);
}

// The synthetic trial uses distinct canonical IDs even across providers.
export function distinctRetirementIds(
  { destination, retired, sibling, replacement }: Inventory,
  deployments: ReadonlyArray<typeof PreviewDeploymentId.Type>,
) {
  const { cluster, tunnel, databaseServer, context } = destination;
  const ids = [
    ...deployments,
    cluster,
    tunnel,
    databaseServer,
    context.account,
    context.worker,
    ...[retired, sibling, replacement].flatMap((entry) => [
      entry.previewId,
      ...Object.values(entry.resources),
    ]),
  ];
  return new Set(ids.map((value) => value.toLowerCase())).size === ids.length;
}

function reconciled(
  registered: Inventory,
  { ownership, absence, retained }: Trace,
) {
  return (
    sameInventory(registered, ownership.present) &&
    sameDestination(registered.destination, absence.destination) &&
    sameAllocation(registered.retired, absence.queried) &&
    sameDestination(registered.destination, retained.present.destination) &&
    sameAllocation(registered.sibling, retained.present.sibling) &&
    sameAllocation(registered.replacement, retained.present.replacement)
  );
}

// A short synthetic trial uses a common clock, one still-valid sibling
// session and a new successful read after the last provider observation.
function timely(
  { revocation, ownership, absence, retained, surviving }: Trace,
  now: typeof at.Type,
) {
  return (
    now - revocation.before.startedAt <= 60_000 &&
    revocation.surviving.completedAt < ownership.at &&
    ownership.at < absence.at &&
    absence.at < retained.at &&
    retained.at < surviving.startedAt &&
    surviving.startedAt < surviving.completedAt &&
    surviving.completedAt < revocation.sessionExpiresAt &&
    surviving.completedAt <= now
  );
}

/** Compare operator registration with authenticated observations. This
 * advisory result grants no permission to delete or reuse anything. */
export const assessBackendRetirement = Effect.fn(
  "preview.assessBackendRetirement",
)(function* (registration: unknown, evidence: unknown) {
  const registered = yield* Schema.decodeUnknownEffect(RetirementRegistration)(
    registration,
    strict,
  ).pipe(Effect.mapError(() => refuse("registration")));
  const trace = yield* Schema.decodeUnknownEffect(RetirementTrace)(
    evidence,
    strict,
  ).pipe(Effect.mapError(() => refuse("evidence")));
  const { run } = yield* assessPreviewRevocation(
    registered.trial,
    trace.revocation,
  ).pipe(Effect.mapError(() => refuse("revocation")));
  if (!isolated(registered, trace)) return yield* refuse("registration");
  if (!reconciled(registered.inventory, trace))
    return yield* refuse("ownership");
  const { startedAt, completedAt } = trace.surviving;
  if (
    !sameRead(
      { ...trace.revocation.surviving, startedAt, completedAt },
      trace.surviving,
    )
  )
    return yield* refuse("sibling");
  const now = yield* Schema.decodeEffect(at)(
    yield* Clock.currentTimeMillis,
  ).pipe(Effect.mapError(() => refuse("timing")));
  if (!timely(trace, now)) return yield* refuse("timing");
  return { advisory: true, run, observedAt: completedAt } as const;
});
