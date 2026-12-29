import { Effect, Schema } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import { ManagedTestSetup, prepareManagedPlan } from "./managed-results.ts";

// One independently approved preview and its integrated service. Ref and
// commit labels can move. A different proposal, candidate or repository
// requires a separate comparison.
const samePin = Schema.toEquivalence(CandidatePin);
const pair = Schema.Struct({
  preview: ManagedTestSetup,
  integrated: ManagedTestSetup,
}).check(
  Schema.makeFilter(({ preview, integrated }) => {
    const a = preview.registration.pin;
    const b = integrated.registration.pin;
    return (
      preview.installationId === integrated.installationId &&
      preview.serviceId === integrated.serviceId &&
      !!a.source &&
      !!b.source &&
      samePin(b, {
        ...a,
        source: { ...a.source, ref: b.source.ref },
        base: b.base,
        revision: b.revision,
      })
    );
  }),
);
type Pair = typeof pair.Type;
type Reader = Parameters<typeof prepareManagedPlan>[0]["read"];
const changed = () => PlanError.make({ phase: "changed" });
const same = Schema.toEquivalence(pair);
const decode = Schema.decodeUnknownEffect(pair, { onExcessProperty: "error" });

// The trusted host owns the verified merge mapping, complete registrations
// and immutable trees. It must fence this pair across both reads and delivery.
// Replanning never reserves work or attests to an existing result.
export const prepareIntegration = Effect.fnUntraced(function* (host: {
  readonly current: Effect.Effect<unknown, PlanError>;
  readonly read: Reader;
  readonly authorized: (selected: Pair) => boolean;
}) {
  const read = host.current.pipe(
    Effect.flatMap((value) => decode(value).pipe(Effect.mapError(changed))),
  );
  const approved = yield* read;
  const allowed = () => host.authorized(approved) === true;
  const check = Effect.gen(function* () {
    const granted = yield* Effect.try({
      try: allowed,
      catch: () => PlanError.make({ phase: "grant" }),
    });
    if (!granted) return yield* PlanError.make({ phase: "grant" });
  });
  const guarded = <A>(action: Effect.Effect<A, PlanError>) =>
    Effect.gen(function* () {
      yield* check;
      const result = yield* Effect.result(action);
      yield* check;
      if (result._tag === "Failure") return yield* result.failure;
      return result.success;
    });
  const plan = (setup: typeof ManagedTestSetup.Type) =>
    guarded(
      prepareManagedPlan({
        current: Effect.succeed(setup),
        read: (input) => guarded(Effect.suspend(() => host.read(input))),
      }),
    );
  const preview = yield* plan(approved.preview);
  const integrated = yield* plan(approved.integrated);
  if (!same(approved, yield* guarded(read))) return yield* changed();
  return {
    check,
    allowed,
    previewStatus: preview.status,
    integrated,
    plan: advice(approved, preview, integrated),
  };
});

type Prepared = Effect.Success<ReturnType<typeof prepareManagedPlan>>;
function advice(approved: Pair, preview: Prepared, integrated: Prepared) {
  const {
    installationId,
    serviceId,
    registration: { pin },
  } = approved.integrated;
  const target = {
    advisory: true,
    installationId,
    serviceId,
    preview: approved.preview.registration.pin,
    integrated: pin,
  } as const;
  if (integrated.status !== "needed")
    return {
      ...target,
      status: "held",
      reason: integrated.status,
    } as const;
  const next = integrated.key;
  if (preview.status !== "needed")
    return {
      ...target,
      status: "replan",
      reason: "no-preview-test",
      next,
    } as const;
  if (preview.key.fingerprint !== next.fingerprint)
    return {
      ...target,
      status: "replan",
      reason: "changed-inputs",
      previous: preview.key,
      next,
    } as const;
  return {
    ...target,
    status: "matching-inputs",
    previous: preview.key,
    next,
  } as const;
}

export const planIntegratedTest = Effect.fn("managed.integration")(function* (
  host: Parameters<typeof prepareIntegration>[0],
) {
  return (yield* prepareIntegration(host)).plan;
});
