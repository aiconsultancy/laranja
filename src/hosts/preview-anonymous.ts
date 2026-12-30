import { Effect, Schema } from "effect";

import {
  assessPreviewIsolation,
  IsolationError,
  IsolationTrace,
} from "./preview-isolation.ts";
import { AnonymousRouteDenial, RevocationTrial } from "./preview-revocation.ts";

const { routes } = RevocationTrial.fields;
const probe = {
  storeAccessed: Schema.Literal(false),
  redirected: Schema.Literal(false),
};
const pair = Schema.Struct({
  read: Schema.Struct({ ...AnonymousRouteDenial.fields.read.fields, ...probe }),
  write: Schema.Struct({
    ...AnonymousRouteDenial.fields.write.fields,
    ...probe,
  }),
});
export const AnonymousPreviewTrace = Schema.Struct({
  isolation: IsolationTrace,
  retired: Schema.NonEmptyArray(pair),
  sibling: Schema.NonEmptyArray(pair),
});

const strict = { onExcessProperty: "error" } as const;
const refuse = (reason: IsolationError["reason"]) =>
  IsolationError.make({ reason });
const sameRoute = Schema.toEquivalence(pair.fields.read.fields.route);
const sameWrite = Schema.toEquivalence(pair.fields.write.fields.target);
type Trace = typeof AnonymousPreviewTrace.Type;

// Apply the same inventory rules in both directions. Never infer the
// sibling's older deployments or alternate origins from observer replies.
function validSibling(
  isolation: Trace["isolation"],
  inventory: typeof routes.Type,
) {
  const { trial, siblingDeployment, siblingApi, siblingAudience } =
    isolation.registration;
  const { context } = trial;
  const excluded = new Set<string>([
    trial.apiOrigin,
    context.client.issuer,
    context.issuer,
    ...trial.routes.map((route) => route.origin),
  ]);
  const current = inventory.filter(
    (route) =>
      route.kind === "deployment" &&
      route.generation === trial.sibling.generation,
  );
  return (
    current.length === 1 &&
    current[0]?.origin === siblingDeployment &&
    inventory.every((route) => !excluded.has(route.origin)) &&
    Schema.is(RevocationTrial)({
      ...trial,
      apiOrigin: siblingApi,
      context: { ...context, audience: siblingAudience },
      retired: trial.sibling,
      sibling: trial.retired,
      routes: inventory,
    })
  );
}

function compareRoutes(
  expected: typeof routes.Type,
  results: Trace["retired"],
  isolation: Trace["isolation"],
  first: number,
) {
  const {
    audit,
    registration: { trial },
  } = isolation;
  if (expected.length !== results.length) return refuse("identity");
  for (const [index, { read, write }] of results.entries()) {
    const route = expected[index];
    if (
      !route ||
      read.target.path !== trial.operations.read.path ||
      !sameWrite(write.target, trial.operations.write)
    )
      return refuse("isolation");
    for (const result of [read, write]) {
      if (result.run !== audit.run || !sameRoute(route, result.route))
        return refuse("identity");
      if (!(
        audit.startedAt < result.startedAt &&
        result.startedAt < result.completedAt &&
        result.completedAt < first
      ))
        return refuse("timing");
    }
  }
  return undefined;
}

export const assessAnonymousPreviews = Effect.fn("preview.assessAnonymous")(
  function* (registration: unknown, siblingRoutes: unknown, evidence: unknown) {
    const inventory = yield* Schema.decodeUnknownEffect(routes)(
      siblingRoutes,
      strict,
    ).pipe(Effect.mapError(() => refuse("registration")));
    const trace = yield* Schema.decodeUnknownEffect(AnonymousPreviewTrace)(
      evidence,
      strict,
    ).pipe(Effect.mapError(() => refuse("evidence")));
    const { isolation } = trace;
    const report = yield* assessPreviewIsolation(registration, isolation);
    if (!validSibling(isolation, inventory))
      return yield* refuse("registration");
    const {
      before,
      registration: { trial },
    } = isolation;
    const first = Math.min(
      ...[before.retired, before.sibling].flatMap((side) => [
        side.preview.startedAt,
        side.deployment.startedAt,
        side.control.startedAt,
      ]),
    );
    const failure =
      compareRoutes(trial.routes, trace.retired, isolation, first) ??
      compareRoutes(inventory, trace.sibling, isolation, first);
    if (failure) return yield* failure;
    return report;
  },
);
