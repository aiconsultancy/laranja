import { Schema } from "effect";

import { State } from "../../src/release/index.ts";
import type { Target } from "./delivery.ts";
import {
  Change,
  type Environment,
  inFlight,
  isDigest,
  isRollback,
  ReleaseId,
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

type Proof = typeof Change.fields.action.cases.Rollback.fields.proof.Type;
const sameProof = Schema.toEquivalence(
  Change.fields.action.cases.Rollback.fields.proof,
);

// One content-addressed evidence object names one release. Import
// checked that object's proof predated the pointer. The promotion
// command digest also pins the evidence ID, even on a later rollback.
export function consistentEvidence(
  original: typeof State.Type,
  stages: readonly (typeof State.Type)[],
  retained: Model,
  proofs: readonly Proof[],
) {
  const imported = new Map<
    Proof["id"],
    { release: Proof["release"]; before: number }
  >();
  for (const stage of [original, ...stages]) {
    for (const [id, release] of [
      [stage.currentEvidence, stage.current],
      [stage.previousEvidence, stage.previous],
    ] as const) {
      if (!id) continue;
      const prior = imported.get(id);
      if (!release || (prior && prior.release !== release)) return false;
      if (!prior || stage.generation < prior.before)
        imported.set(id, { release, before: stage.generation });
    }
  }

  for (const [id, release] of [
    [retained.liveEvidence, retained.live],
    [retained.previous?.evidence, retained.previous?.release],
  ] as const) {
    if (!id) continue;
    const prior = imported.get(id);
    if (!prior) continue;
    if (!release || release !== ReleaseId.make(prior.release)) return false;
    if (id === original.currentEvidence || id === original.previousEvidence)
      continue;
    // A site outside the imported slots needed a coordinator promotion.
    // Its proof had to be ready before every staging that used it.
    const steps = prior.before - original.generation;
    if (!available(original, { release, evidence: id }, steps)) return false;
    if (
      id === retained.liveEvidence &&
      retained.previous &&
      !available(original, retained.previous, steps - 1)
    )
      return false;
  }

  const evidence = new Map<Proof["id"], Proof>();
  const commands = new Map<Proof["promotionId"], Proof["id"]>();
  for (const proof of proofs) {
    const prior = imported.get(proof.id);
    const known = evidence.get(proof.id);
    const command = commands.get(proof.promotionId);
    if (
      (prior &&
        (prior.release !== proof.release ||
          proof.generation >= prior.before)) ||
      (known && !sameProof(known, proof)) ||
      (command && command !== proof.id)
    )
      return false;
    evidence.set(proof.id, proof);
    commands.set(proof.promotionId, proof.id);
  }
  return true;
}

// A verified site can first be live at Import, after one switch, or
// after switching away and back to the same bytes with fresh evidence.
function available(
  original: typeof State.Type,
  { release, evidence }: Site,
  steps: number,
) {
  const current = original.current && ReleaseId.make(original.current);
  if (evidence === original.currentEvidence)
    return steps >= 0 && release === current;
  if (evidence === original.previousEvidence)
    return (
      steps >= 1 &&
      !!original.currentEvidence &&
      !!original.previous &&
      release === ReleaseId.make(original.previous)
    );
  return steps >= (original.currentEvidence && release === current ? 2 : 1);
}

// A proof fixes the generation before its promotion. A fresh rollback
// target needed that promotion and another switch to become eligible.
export function possibleRollback(
  original: typeof State.Type,
  retained: Model,
  generation: Model["generation"],
  proof: Proof,
) {
  if (!isDigest(proof.promotionId)) return false;
  if (
    proof.id === original.currentEvidence ||
    proof.id === original.previousEvidence
  )
    return (
      !!original.currentEvidence &&
      proof.release ===
        (proof.id === original.currentEvidence
          ? original.current
          : original.previous) &&
      proof.generation < original.generation
    );
  const before = proof.generation - original.generation;
  if (
    before < 0 ||
    proof.generation > generation - 2 ||
    (original.currentEvidence &&
      proof.release === original.current &&
      before === 0)
  )
    return false;

  // A failed observation leaves both slots intact. When recovering to
  // live, its predecessor had to be available *before* that promotion.
  if (!retained.failed || retained.liveEvidence !== proof.id) return true;
  if (retained.previous) return available(original, retained.previous, before);
  // Otherwise the slot was consumed by a rollback and another switch
  // failed, unless Import had no verified site to retain.
  return !original.currentEvidence || proof.generation <= generation - 4;
}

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

  const promoted = (steps: number) =>
    steps >= 1 &&
    !!liveEvidence &&
    liveEvidence !== original.currentEvidence &&
    liveEvidence !== original.previousEvidence &&
    (previous
      ? available(original, previous, steps - 1)
      : !initial.liveEvidence);
  // A rollback consumes the slot. The first can restore the imported
  // predecessor. Otherwise a site had to be live before the failed or
  // successful switch that made it eligible for rollback.
  const rolledBack = (steps: number) =>
    !previous &&
    !!liveEvidence &&
    (steps === 1
      ? live === initial.previous?.release &&
        liveEvidence === initial.previous.evidence
      : available(
          original,
          { release: live, evidence: liveEvidence },
          steps - 2,
        ));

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
