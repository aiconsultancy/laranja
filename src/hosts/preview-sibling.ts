import { Effect, Schema } from "effect";

import {
  assessPreviewIsolation,
  IsolationError,
  IsolationTrace,
} from "./preview-isolation.ts";
import { RevocationTrace } from "./preview-revocation.ts";

const { applied, afterReplay } = IsolationTrace.fields;
const { preview, control } = afterReplay.fields.retired.fields;
const {
  run,
  actor,
  origin,
  issuer,
  subject,
  destination,
  startedAt,
  completedAt,
} = preview.fields;
const { issuedAt, expiresAt, previewId, audience } =
  RevocationTrace.fields.original.fields;

// The observer authenticates a valid source Worker token for the other API.
// A client refusal or an invalid audience cannot establish subject isolation.
const denied = {
  run,
  actor,
  origin,
  issuer,
  subject,
  previewId,
  audience,
  candidateId: destination.fields.candidateId,
  generation: destination.fields.generation,
  execution: Schema.Literal("preview"),
  issuedAt,
  expiresAt,
  startedAt,
  completedAt,
  destination,
  status: Schema.Literal(403),
  decision: Schema.Literal("subject-denied"),
  storeAccessed: Schema.Literal(false),
  protectedDataDisclosed: Schema.Literal(false),
  mutationApplied: Schema.Literal(false),
};
const pair = Schema.Struct({
  read: Schema.Struct({ ...denied, target: preview.fields.target }),
  write: Schema.Struct({ ...denied, target: applied.fields.target }),
});
const routes = Schema.Struct({ preview: pair, deployment: pair });
const continuous = Schema.Struct({
  ...control.fields,
  verifiedThroughout: Schema.Literal(true),
});
export const SiblingDenialTrace = Schema.Struct({
  isolation: IsolationTrace,
  retiredToSibling: routes,
  siblingToRetired: routes,
  controls: Schema.Struct({ retired: continuous, sibling: continuous }),
});

type Trace = typeof SiblingDenialTrace.Type;
const sameDestination = Schema.toEquivalence(destination);
const sameWrite = Schema.toEquivalence(applied.fields.target);
const sameControl = Schema.toEquivalence(control);
const refuse = (reason: IsolationError["reason"]) =>
  IsolationError.make({ reason });

// Both service controls must span all eight denials. Use the same audit
// as the replay so the only permitted change precedes every denial.
function coverage({ isolation, controls }: Trace) {
  const { replay, afterReplay } = isolation;
  const firstRead = Math.min(
    ...[afterReplay.retired, afterReplay.sibling].flatMap((side) => [
      side.preview.startedAt,
      side.deployment.startedAt,
      side.control.startedAt,
    ]),
  );
  for (const key of ["retired", "sibling"] as const) {
    const observed = controls[key];
    const { startedAt, completedAt } = observed;
    if (
      !sameControl(observed, {
        ...afterReplay[key].control,
        startedAt,
        completedAt,
      })
    )
      return refuse("isolation");
    if (startedAt <= replay.completedAt || completedAt >= firstRead)
      return refuse("timing");
  }
  return undefined;
}

function matches(
  probe: typeof pair.Type.read | typeof pair.Type.write,
  worker: typeof preview.Type,
  target: typeof destination.Type,
) {
  return (
    probe.run === worker.run &&
    probe.actor === worker.actor &&
    probe.origin === worker.origin &&
    probe.issuer === worker.issuer &&
    probe.subject === worker.subject &&
    probe.candidateId === worker.destination.candidateId &&
    probe.generation === worker.destination.generation &&
    probe.previewId === worker.destination.previewId &&
    probe.audience === target.audience &&
    sameDestination(probe.destination, target)
  );
}

function direction(trace: Trace, from: keyof Trace["controls"]) {
  const { isolation, controls } = trace;
  const { operations } = isolation.registration.trial;
  const source = isolation.afterReplay[from];
  const probes =
    from === "retired" ? trace.retiredToSibling : trace.siblingToRetired;
  const other = from === "retired" ? controls.sibling : controls.retired;
  for (const route of ["preview", "deployment"] as const) {
    const { read, write } = probes[route];
    if (
      read.target.path !== operations.read.path ||
      !sameWrite(write.target, operations.write)
    )
      return refuse("isolation");
    for (const probe of [read, write]) {
      if (!matches(probe, source[route], other.destination))
        return refuse("identity");
      if (
        probe.issuedAt > probe.startedAt ||
        probe.startedAt >= probe.completedAt ||
        probe.completedAt >= probe.expiresAt ||
        ![controls.retired, controls.sibling].every(
          (sample) =>
            sample.startedAt < probe.startedAt &&
            probe.completedAt < sample.completedAt,
        )
      )
        return refuse("timing");
    }
  }
  return undefined;
}

// Recheck the independent registration, complete effect history and
// positive reads before using them to identify either side of a denial.
export const assessSiblingDenials = Effect.fn("preview.assessSiblingDenials")(
  function* (registration: unknown, evidence: unknown) {
    const trace = yield* Schema.decodeUnknownEffect(SiblingDenialTrace)(
      evidence,
      {
        onExcessProperty: "error",
      },
    ).pipe(Effect.mapError(() => refuse("evidence")));
    const report = yield* assessPreviewIsolation(registration, trace.isolation);
    const failure =
      coverage(trace) ??
      direction(trace, "retired") ??
      direction(trace, "sibling");
    if (failure) return yield* failure;
    return report;
  },
);
