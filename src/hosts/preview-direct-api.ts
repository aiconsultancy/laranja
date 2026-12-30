import { Effect, Schema } from "effect";

import {
  assessPreviewIsolation,
  IsolationError,
  IsolationTrace,
} from "./preview-isolation.ts";
import { RevocationTrace } from "./preview-revocation.ts";

const { health, anonymousApi, clientApi } =
  RevocationTrace.fields.beforeRemoval.fields;
const unserved = {
  redirected: Schema.Literal(false),
  storeAccessed: Schema.Literal(false),
};
const direct = Schema.Struct({
  health: Schema.Struct({
    ...health.fields,
    redirected: Schema.Literal(false),
  }),
  anonymousApi: Schema.Struct({
    read: Schema.Struct({ ...anonymousApi.fields.read.fields, ...unserved }),
    write: Schema.Struct({ ...anonymousApi.fields.write.fields, ...unserved }),
  }),
  clientApi: Schema.Struct({
    read: Schema.Struct({ ...clientApi.fields.read.fields, ...unserved }),
    write: Schema.Struct({ ...clientApi.fields.write.fields, ...unserved }),
  }),
});
export const DirectApiTrace = Schema.Struct({
  isolation: IsolationTrace,
  retired: direct,
  sibling: direct,
});
const sameWrite = Schema.toEquivalence(clientApi.fields.write.fields.target);
const refuse = (reason: IsolationError["reason"]) =>
  IsolationError.make({ reason });

function compareDenials(
  { anonymousApi, clientApi }: typeof direct.Type,
  {
    registration: {
      trial: { context, operations },
    },
  }: typeof IsolationTrace.Type,
  controls: readonly (typeof direct.Type.health)[],
) {
  for (const pair of [anonymousApi, clientApi]) {
    if (
      pair.read.target.path !== operations.read.path ||
      !sameWrite(pair.write.target, operations.write)
    )
      return refuse("isolation");
    for (const probe of [pair.read, pair.write]) {
      if (probe.actor !== null && probe.actor !== context.sessionRef)
        return refuse("identity");
      if (!(
        probe.startedAt < probe.completedAt &&
        controls.every(
          (control) =>
            control.startedAt < probe.startedAt &&
            probe.completedAt < control.completedAt,
        )
      ))
        return refuse("timing");
    }
  }
  return undefined;
}

// Independent continuous controls bracket all denials before either seed read.
export const assessDirectApiDenials = Effect.fn(
  "preview.assessDirectApiDenials",
)(function* (registration: unknown, evidence: unknown) {
  const trace = yield* Schema.decodeUnknownEffect(DirectApiTrace)(evidence, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => refuse("evidence")));
  const { isolation } = trace;
  const report = yield* assessPreviewIsolation(registration, isolation);
  const {
    before,
    audit,
    registration: {
      trial: { context, operations },
    },
  } = isolation;
  const first = Math.min(
    ...[before.retired, before.sibling].flatMap(
      ({ control, preview, deployment }) => [
        control.startedAt,
        preview.startedAt,
        deployment.startedAt,
      ],
    ),
  );
  const controls = [trace.retired.health, trace.sibling.health];
  for (const side of ["retired", "sibling"] as const) {
    const { health, anonymousApi, clientApi } = trace[side];
    const { backend, apiOrigin } = before[side].control.destination;
    if (health.startedAt <= audit.startedAt || health.completedAt >= first)
      return yield* refuse("timing");
    if (
      health.actor !== context.controlRef ||
      health.target.path !== operations.health.path
    )
      return yield* refuse("identity");
    for (const probe of [
      health,
      anonymousApi.read,
      anonymousApi.write,
      clientApi.read,
      clientApi.write,
    ]) {
      if (
        probe.backend !== backend ||
        probe.apiOrigin !== apiOrigin ||
        probe.run !== context.run
      )
        return yield* refuse("identity");
    }
    const failure = compareDenials(trace[side], isolation, controls);
    if (failure) return yield* failure;
  }
  return report;
});
