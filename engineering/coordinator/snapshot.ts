import { Schema } from "effect";

import { State } from "../../src/release/index.ts";
import type { Target } from "./delivery.ts";
import {
  type Environment,
  inFlight,
  isRollback,
  type Scope,
} from "./environment.ts";

// Preserve the original pointer. Project only evidence-backed recovery targets.
export function snapshot(
  scope: typeof Scope.Type,
  state: typeof State.Type,
): typeof Environment.definition.state.Encoded {
  return {
    _tag: "idle",
    staticScope: scope,
    generation: state.generation,
    live: state.current,
    ...(state.currentEvidence ? { liveEvidence: state.currentEvidence } : {}),
    ...(state.currentEvidence && state.previous && state.previousEvidence
      ? {
          previous: {
            release: state.previous,
            evidence: state.previousEvidence,
          },
        }
      : {}),
  };
}

type Model = typeof Environment.definition.state.Type;
type Site = NonNullable<Model["previous"]>;
const digest = Schema.is(State.fields.current);

// A reservation leaves the generation alone. Start and Rollback advance it
// before Observe settles. Only successful observations move the two slots.
// Check whether the slots fit in that many steps, without walking a journal
// or assuming which of the overwritten operations succeeded.
export function possibleSnapshot(
  original: typeof State.Type,
  state: Model,
  applied: typeof Target.Type,
) {
  const { live, liveEvidence, previous, staticScope } = state;
  if (
    !staticScope ||
    !live ||
    !digest(live) ||
    (previous &&
      (!digest(previous.release) ||
        previous.release === live ||
        !liveEvidence ||
        previous.evidence === liveEvidence))
  )
    return false;
  const initial = snapshot(staticScope, original);
  const same =
    live === initial.live &&
    liveEvidence === initial.liveEvidence &&
    previous?.release === initial.previous?.release &&
    previous?.evidence === initial.previous?.evidence;
  const completed =
    state.generation - original.generation - (inFlight(state) ? 1 : 0);
  if (completed <= 0) return completed === 0 && !state.failed && same;

  // A verified site can first be live at Import, after one switch, or
  // after switching away and back to the same bytes with fresh evidence.
  const available = ({ release, evidence }: Site, steps: number) => {
    if (evidence === original.currentEvidence)
      return steps >= 0 && release === initial.live;
    if (evidence === original.previousEvidence)
      return steps >= 1 && release === initial.previous?.release;
    return steps >= (initial.liveEvidence && release === initial.live ? 2 : 1);
  };
  const promoted = (steps: number) =>
    steps >= 1 &&
    !!liveEvidence &&
    liveEvidence !== original.currentEvidence &&
    liveEvidence !== original.previousEvidence &&
    (previous ? available(previous, steps - 1) : !initial.liveEvidence);
  // A rollback consumes the slot. The first can restore the imported
  // predecessor. Otherwise a site had to be live before the failed or
  // successful switch that made it eligible for rollback.
  const rolledBack = (steps: number) =>
    !previous &&
    !!liveEvidence &&
    (steps === 1
      ? live === initial.previous?.release &&
        liveEvidence === initial.previous.evidence
      : available({ release: live, evidence: liveEvidence }, steps - 2));

  // If a successor was already acknowledged, its target overwrote the
  // last settled target. Otherwise we still know the kind of operation.
  const known = applied.generation === original.generation + completed;
  const rollback = isRollback(applied.plan);
  if (!state.failed)
    return (
      ((!known || rollback) && rolledBack(completed)) ||
      ((!known || !rollback) && promoted(completed))
    );

  // Failures retain both slots. They may follow one another, including
  // after a first rollback, without ever changing the verified site.
  const retained = (steps: number) =>
    steps >= 0 &&
    (same ||
      promoted(steps) ||
      rolledBack(steps) ||
      (steps >= 1 && rolledBack(1)));
  if (!known || !rollback) return retained(completed - 1);

  // A failed rollback to live needed a preceding failure. A rollback to
  // previous needed the original slot or a just-completed promotion.
  const { release, evidence } = applied.plan;
  if (release === live && evidence === liveEvidence)
    return retained(completed - 2);
  return (
    previous?.release === release &&
    previous.evidence === evidence &&
    (completed === 1 ? same : promoted(completed - 1))
  );
}
