import { Effect, Schema } from "effect";

import { IsolationError } from "./preview-isolation.ts";
import {
  matchesPreviewSource,
  assessSiblingDenials,
  SiblingDenialTrace,
} from "./preview-sibling.ts";

const { controls, retiredToSibling } = SiblingDenialTrace.fields;
const { read, write } = retiredToSibling.fields.preview.fields;
const { destination, ...source } = read.fields;
const { backend, apiOrigin, storeId, audience } = destination.fields;
// Operator pin for an isolated, synthetic service. Never a production binding.
export const DisposableApi = Schema.Struct({
  backend,
  apiOrigin,
  storeId,
  audience,
  controlRef: source.actor,
  controlDigest: write.fields.target.fields.bodyDigest,
  disposable: Schema.Literal(true),
});
const denied = {
  ...source,
  destination: DisposableApi,
  redirected: Schema.Literal(false),
};
const pair = Schema.Struct({
  read: Schema.Struct(denied),
  write: Schema.Struct({ ...denied, target: write.fields.target }),
});
const routes = Schema.Struct({ preview: pair, deployment: pair });
const { run, actor, startedAt, completedAt } = source;
const success = {
  run,
  actor,
  startedAt,
  completedAt,
  destination: DisposableApi,
  status: Schema.Literal(200),
  redirected: Schema.Literal(false),
};
const control = Schema.Struct({
  ...success,
  target: source.target,
  verifiedThroughout: controls.fields.retired.fields.verifiedThroughout,
  dataDigest: write.fields.target.fields.bodyDigest,
  mutationApplied: Schema.Literal(false),
});
export const DisposableDenialTrace = Schema.Struct({
  siblingDenials: SiblingDenialTrace,
  write: Schema.Struct({
    ...success,
    target: write.fields.target,
    mutationApplied: Schema.Literal(true),
  }),
  control,
  audit: Schema.Struct({
    run,
    storeId,
    startedAt,
    completedAt,
    allEffectsAccountedFor: Schema.Literal(true),
    mutations: Schema.Tuple([
      Schema.Struct({
        storeId,
        actor,
        at: completedAt,
        target: write.fields.target,
      }),
    ]),
  }),
  retired: routes,
  sibling: routes,
});
type Trace = typeof DisposableDenialTrace.Type;
type Api = typeof DisposableApi.Type;
const sameApi = Schema.toEquivalence(DisposableApi);
const sameWrite = Schema.toEquivalence(write.fields.target);
const strict = { onExcessProperty: "error" } as const;
const refuse = (reason: IsolationError["reason"]) =>
  IsolationError.make({ reason });

function separate(
  api: Api,
  {
    siblingDenials: {
      isolation: { registration },
    },
  }: Trace,
) {
  const { trial, siblingApi, siblingAudience, siblingDeployment } =
    registration;
  const { context, retired, sibling } = trial;
  const ids = [
    api.backend,
    api.storeId,
    context.account,
    context.worker,
    ...[retired, sibling].flatMap((s) => [s.backend, s.storeId, s.previewId]),
  ];
  const origins = new Set<string>([
    trial.apiOrigin,
    siblingApi,
    siblingDeployment,
    sibling.origin,
    context.issuer,
    context.client.issuer,
    ...trial.routes.map((route) => route.origin),
  ]);
  return (
    !origins.has(api.apiOrigin) &&
    new Set(ids.map((id) => id.toLowerCase())).size === ids.length &&
    api.controlDigest !== trial.operations.write.bodyDigest &&
    api.controlDigest !== String(retired.dataDigest) &&
    api.controlDigest !== String(sibling.dataDigest) &&
    api.audience !== context.audience &&
    api.audience !== siblingAudience &&
    ![context.sessionRef, context.assertionRef, context.controlRef].includes(
      api.controlRef,
    )
  );
}

function corroborate({ audit, write }: Trace) {
  const [change] = audit.mutations;
  return (
    change.actor === write.actor &&
    change.storeId === audit.storeId &&
    sameWrite(change.target, write.target) &&
    write.startedAt < change.at &&
    change.at < write.completedAt
  );
}

function checkControl(api: Api, trace: Trace) {
  const {
    audit,
    control,
    write,
    siblingDenials: { isolation },
  } = trace;
  const { operations, context } = isolation.registration.trial;
  if (
    ![control, write].every(
      (c) =>
        c.actor === api.controlRef &&
        c.run === context.run &&
        sameApi(c.destination, api),
    ) ||
    audit.run !== context.run ||
    audit.storeId !== api.storeId
  )
    return refuse("identity");
  if (
    !sameWrite(write.target, {
      ...operations.write,
      bodyDigest: api.controlDigest,
    }) ||
    control.target.path !== operations.read.path ||
    control.dataDigest !== write.target.bodyDigest
  )
    return refuse("isolation");
  if (!corroborate(trace)) return refuse("isolation");
  if (!(
    audit.startedAt === isolation.audit.startedAt &&
    audit.completedAt === isolation.audit.completedAt &&
    audit.startedAt < write.startedAt &&
    write.startedAt < write.completedAt &&
    write.completedAt < control.startedAt &&
    control.completedAt < audit.completedAt
  ))
    return refuse("timing");
  return undefined;
}

function checkSource(api: Api, trace: Trace, side: "retired" | "sibling") {
  const { control, siblingDenials } = trace;
  const { operations } = siblingDenials.isolation.registration.trial;
  for (const route of ["preview", "deployment"] as const) {
    const worker = siblingDenials.isolation.afterReplay[side][route];
    const { read, write } = trace[side][route];
    if (
      read.target.path !== operations.read.path ||
      !sameWrite(write.target, operations.write)
    )
      return refuse("isolation");
    for (const probe of [read, write]) {
      if (!(
        matchesPreviewSource(probe, worker, api.audience) &&
        sameApi(probe.destination, api)
      ))
        return refuse("identity");
      if (!(
        probe.issuedAt <= probe.startedAt &&
        probe.startedAt < probe.completedAt &&
        probe.completedAt < probe.expiresAt &&
        [
          control,
          siblingDenials.controls.retired,
          siblingDenials.controls.sibling,
        ].every(
          (c) =>
            c.startedAt < probe.startedAt && probe.completedAt < c.completedAt,
        )
      ))
        return refuse("timing");
    }
  }
  return undefined;
}

export const assessDisposableDenials = Effect.fn(
  "preview.assessDisposableDenials",
)(function* (registration: unknown, expected: unknown, evidence: unknown) {
  const api = yield* Schema.decodeUnknownEffect(DisposableApi)(
    expected,
    strict,
  ).pipe(Effect.mapError(() => refuse("registration")));
  const trace = yield* Schema.decodeUnknownEffect(DisposableDenialTrace)(
    evidence,
    strict,
  ).pipe(Effect.mapError(() => refuse("evidence")));
  const report = yield* assessSiblingDenials(
    registration,
    trace.siblingDenials,
  );
  if (!separate(api, trace)) return yield* refuse("registration");
  const failure =
    checkControl(api, trace) ??
    checkSource(api, trace, "retired") ??
    checkSource(api, trace, "sibling");
  if (failure) return yield* failure;
  return { ...report, assessment: "disposable-api" as const };
});
