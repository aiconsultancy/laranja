import { Context, Effect, Schema } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import { prepareIntegration } from "./managed-integration.ts";
import {
  ManagedExecution,
  ManagedTestResult,
  ManagedTestSetup,
} from "./managed-results.ts";
import { ManagedRun } from "./managed-run-contract.ts";

// A verified past run can illustrate cost. Its result cannot authorise
// reuse, suppress a trigger or predict the duration of a future run.
const Measurement = Schema.Struct({
  run: ManagedRun,
  execution: ManagedExecution,
  result: ManagedTestResult,
});
export const ManagedTriggerComparison = Schema.Struct({
  active: ManagedTestSetup,
  proposed: ManagedTestSetup,
  measurement: Schema.NullOr(Measurement),
});
type Selection = typeof ManagedTriggerComparison.Type;

export class ManagedTriggerHost extends Context.Service<
  ManagedTriggerHost,
  {
    readonly current: Effect.Effect<unknown, PlanError>;
    readonly read: Parameters<typeof prepareIntegration>[0]["read"];
    readonly authorized: (selection: Selection) => boolean;
    // Privately bind two distinct triggers enabled for the same event.
    // Confirm both setups and overlap if runnable. The planner decides
    // whether either recipe is skipped or awaiting review.
    readonly confirmed: (selection: Selection) => boolean;
    // Authenticate this exact run and result from the selected active trigger.
    readonly verifiedRun: (measurement: typeof Measurement.Type) => boolean;
  }
>()("laranja/hosts/ManagedTriggerHost") {}

const same = Schema.toEquivalence(ManagedTriggerComparison);
const sameKey = Schema.toEquivalence(ManagedRun.fields.key);
const samePin = Schema.toEquivalence(CandidatePin);
const sameExecution = Schema.toEquivalence(ManagedExecution);
const changed = () => PlanError.make({ phase: "changed" });
const invalid = () => PlanError.make({ phase: "evidence" });
const decode = Schema.decodeUnknownEffect(ManagedTriggerComparison, {
  onExcessProperty: "error",
});

// Redact provider failures before they reach the input planner's span.
const redacted = <A, R>(action: Effect.Effect<A, PlanError, R>) =>
  action.pipe(
    Effect.mapError(({ phase }) => PlanError.make({ phase })),
    Effect.catchDefect(() => Effect.fail(invalid())),
  );

function eligible(
  { run, execution, result }: typeof Measurement.Type,
  active: Selection["active"],
  key: typeof ManagedRun.Type.key,
) {
  return (
    !!active.execution &&
    sameExecution(execution, active.execution) &&
    samePin(run.pin, active.registration.pin) &&
    sameKey(run.key, key) &&
    sameKey(result.key, key) &&
    result.head === run.pin.revision
  );
}

// Reuse the two-plan comparison for one candidate across refs. It checks
// the shared selection before reading trees and rechecks access around
// every source read. Keep the entire private snapshot under the same fence.
export const checkManagedDuplicate = Effect.gen(function* () {
  const host = yield* ManagedTriggerHost;
  const current = host.current.pipe(
    Effect.flatMap((raw) => decode(raw).pipe(Effect.mapError(changed))),
  );
  const selected = yield* current;
  const { active, proposed, measurement } = selected;
  const allowed = () =>
    host.authorized(selected) === true &&
    host.confirmed(selected) === true &&
    host.authorized(selected) === true;
  const { check, plan, previewStatus } = yield* prepareIntegration({
    current: Effect.succeed({ preview: active, integrated: proposed }),
    read: (input) => redacted(Effect.suspend(() => host.read(input))),
    authorized: allowed,
  });
  const latest = yield* Effect.result(current);
  yield* check;
  if (latest._tag === "Failure" || !same(selected, latest.success))
    return yield* changed();

  const advisory = true;
  if (plan.status === "held")
    return {
      advisory,
      status: "held",
      side: "proposed",
      reason: plan.reason,
    } as const;
  if (previewStatus !== "needed")
    return {
      advisory,
      status: "held",
      side: "active",
      reason: previewStatus,
    } as const;
  if (plan.status === "replan") {
    if (plan.reason === "no-preview-test") return yield* changed();
    const reason: "changed-inputs" = plan.reason;
    return { advisory, status: "different", reason } as const;
  }
  const match = {
    advisory,
    status: "duplicate",
    reason: "matching-inputs",
  } as const;
  const unknownCost = { ...match, cost: { status: "unknown" } } as const;
  if (!measurement || !eligible(measurement, active, plan.previous))
    return unknownCost;
  const verified = yield* Effect.try({
    try: () => host.verifiedRun(measurement) === true,
    catch: invalid,
  }).pipe(Effect.orElseSucceed(() => false));
  yield* check;
  if (!verified) return unknownCost;
  return {
    ...match,
    cost: { status: "measured", durationMs: measurement.result.durationMs },
  } as const;
}).pipe(redacted, Effect.withSpan("managed.duplicate"));
