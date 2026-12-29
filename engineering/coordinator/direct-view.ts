import type { DurableObjectState } from "@cloudflare/workers-types";
import { Cause, Clock, Effect, Option, Schema } from "effect";

import { verifier } from "../../src/hosts/access.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { deny, observationWindowMs } from "./authority.ts";
import { Target } from "./delivery.ts";
import { observationRegistration } from "./direct-admission.ts";
import { directSnapshot } from "./direct-observation.ts";
import { directRequest, matchesDirect } from "./direct-reservation.ts";
import { recoveryClock } from "./hold-clock.ts";
import { authenticatedActor } from "./identity.ts";
import { JournalEntry, journalKey, records } from "./journal.ts";
import { checkWriter, type TrustedBindings } from "./migration.ts";
import { active } from "./permissions.ts";
import { confirmed } from "./worker.ts";

const strict = { onExcessProperty: "error" } as const;
const applied = Schema.decodeUnknownOption(Target, strict);
const decision = Schema.decodeUnknownOption(JournalEntry, strict);
const sameTarget = Schema.toEquivalence(Target);
const verifyReader = verifier({}, "tracked");
const unavailable = () => deny(503);

// The host serialises this read with the same direct writer. No selected
// site or pilot fallback. Only an acknowledged first delivery has this view.
export const directView = Effect.fn("coordinator.directView")(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  request: Request,
  beforeReturn: Effect.Effect<void> = Effect.void,
  beforeJournal: Effect.Effect<void> = Effect.void,
) {
  const { kv } = ctx.storage;
  const live = applied(kv.get("applied"));
  if (Option.isNone(live) || bindings.HANDOVER !== undefined) return deny();
  const target = live.value;
  const { scope, generation, operation, plan } = target;
  const key = journalKey("Observe", operation);
  const settled = kv.get(key) !== undefined;
  const folder = observationRegistration(kv, target, settled);
  if (
    !folder ||
    !matchesDirect(folder) ||
    folder.rules.scope !== scope ||
    ctx.id.name !== scope ||
    request.method !== "POST" ||
    request.url !== folder.binding.origin + "/_direct-view" ||
    generation !== 1 ||
    folder.archive.view.serving.current !== null
  )
    return deny();
  const { rules } = folder;
  const project = rules.policy.changeScope;
  if (
    !project ||
    scope !==
      [project.organizationId, project.projectId, "production"].join("/") ||
    rules.delegations.some((d) => d.operation === operation)
  )
    return deny();
  const source = yield* Clock.Clock;
  const window = recoveryClock(source, 0);
  const started = window.clock.currentTimeMillisUnsafe();
  const reader = yield* authenticatedActor(
    rules.policy,
    request,
    verifyReader,
  ).pipe(
    Effect.provideService(Clock.Clock, window.clock),
    Effect.mapError(() => deny()),
  );
  if (
    !reader.allowed("read") ||
    !reader.allowed("status") ||
    !active(rules, reader.principal, started)
  )
    return deny();

  const verifiedAt = window.clock.currentTimeMillisUnsafe();
  if (
    !window.validAt(reader.sessionActiveAt, verifiedAt, verifiedAt) ||
    !active(rules, reader.principal, verifiedAt)
  )
    return deny();
  const result = yield* Effect.gen(function* () {
    const original = yield* directRequest(folder, operation);
    if (
      original.generation !== 0 ||
      !sameTarget({ ...target, generation: original.generation }, original)
    )
      return unavailable();
    yield* checkWriter(kv, bindings, request, scope);
    if (
      !(yield* confirmed(bindings, target).pipe(Effect.mapError(unavailable)))
    )
      return unavailable();

    yield* beforeJournal;
    if (!plan.evidence) return unavailable();
    let observation;
    if (settled) {
      const entry = decision(kv.get(key));
      if (Option.isNone(entry)) return unavailable();
      const { input } = entry.value;
      if (
        input.action._tag !== "Observe" ||
        input.actor !== rules.observer ||
        !input.allowed ||
        !input.action.fresh ||
        !sameTarget(input, target)
      )
        return unavailable();
      const { observedAt, healthy } = input.action;
      if (observedAt === undefined || observedAt > started)
        return unavailable();
      observation = { input, observedAt, healthy };
    }
    const state = directSnapshot(
      kv,
      folder,
      target,
      original,
      observation?.observedAt ?? started,
      observation?.input,
    );
    const rows = records(kv, scope);
    if (!state || !Array.isArray(rows)) return unavailable();
    const view = yield* Schema.decodeEffect(EnvironmentView)(
      {
        scope,
        generation,
        direct: {
          tests: folder.archive.view.tests,
          serviceId: folder.binding.serviceId,
          planId: plan.id,
        },
        current: plan.release,
        previous: null,
        changeId: null,
        candidate: null,
        evidence: plan.evidence,
        phase: state._tag,
        ...(observation
          ? {
              observedAt: observation.observedAt,
              health: observation.healthy ? "healthy" : "unhealthy",
              blockers: observation.healthy
                ? []
                : [
                    "The independent check failed. Investigate before recovery.",
                  ],
            }
          : {
              health: "unknown",
              blockers: ["Awaiting the independent service check."],
            }),
        actions: [],
        history: rows
          .reverse()
          .map(({ operation, result, actor, generation }) => ({
            operation,
            result,
            actor,
            generation,
          })),
      },
      strict,
    ).pipe(Effect.mapError(unavailable));
    // Prepare both representations before the last authority and time check.
    // Expiry changes the health claim only, never the recorded observation.
    const reply = (result: typeof EnvironmentView.Type) =>
      Response.json(result, { headers: { "Cache-Control": "no-store" } });
    const measured = reply(view);
    if (!observation) return measured;
    const stale = reply({
      ...view,
      health: "unknown",
      blockers: [
        ...view.blockers,
        "The observation expired. Check the service independently.",
      ],
    });
    return { observedAt: observation.observedAt, measured, stale };
  }).pipe(
    Effect.orElseSucceed((error) => error),
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterrupts(cause),
      () => Effect.succeed(unavailable()),
    ),
  );

  // Failed backing reads disclose state too. Check the same grant and
  // signed session at delivery regardless of the outcome.
  yield* beforeReturn;
  const returned = source.currentTimeMillisUnsafe();
  if (
    !window.validAt(reader.sessionActiveAt, verifiedAt, returned) ||
    !active(rules, reader.principal, returned)
  )
    return deny();
  if (result instanceof Response) return result;
  return returned - result.observedAt < observationWindowMs
    ? result.measured
    : result.stale;
});
