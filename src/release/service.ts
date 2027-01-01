import { Context, Effect, Schema } from "effect";

import { ReleaseError } from "./errors.ts";
import {
  Generation,
  Receipt,
  State,
  type Evidence,
  type EvidenceId,
  type Principal,
  type Promote,
  type ReleaseCommand,
  type ReleaseRecord,
  type Rollback,
  type Switch,
} from "./schemas.ts";

type Artifact = typeof Receipt.Type.artifactDigest;
type ReleaseState = typeof State.Type;
type Release = Pick<
  typeof ReleaseRecord.Type,
  "generation" | "artifactDigest" | "evidence"
>;

export interface ReleaseActor {
  readonly principal: typeof Principal.Type;
  readonly canVerify: (principal: typeof Principal.Type) => boolean;
}

export class ReleaseChecks extends Context.Service<
  ReleaseChecks,
  {
    /** Load decoded evidence whose bytes match the evidence ID. */
    readonly evidence: (
      id: typeof EvidenceId.Type,
    ) => Effect.Effect<typeof Evidence.Type, ReleaseError>;
    /** Confirm that the exact receipt is still active and its artefact intact. */
    readonly validateReceipt: (
      receipt: typeof Receipt.Type,
    ) => Effect.Effect<void, ReleaseError>;
    /** Verify that stored bytes match the expected digest. */
    readonly verifyArtifact: (
      digest: Artifact,
    ) => Effect.Effect<boolean, ReleaseError>;
    /** Load an earlier release from the history. */
    readonly release: (
      generation: typeof Generation.Type,
    ) => Effect.Effect<Release, ReleaseError>;
  }
>()("laranja/release/ReleaseChecks") {}

export const requireCurrentGeneration = (
  state: ReleaseState,
  generation: typeof Generation.Type,
) =>
  generation === state.generation
    ? Effect.void
    : Effect.fail(ReleaseError.make({ reason: "stale-generation" }));

export const isCurrentWithEvidence = (
  state: ReleaseState,
  artifact: Artifact,
) => state.currentEvidence !== undefined && state.current === artifact;

function promotionRejection(
  command: Promote,
  proof: typeof Evidence.Type,
  actor: ReleaseActor,
): ReleaseError["reason"] | undefined {
  if (proof.verifier === actor.principal || !actor.canVerify(proof.verifier))
    return "verifier-not-independent";
  if (
    proof.generation !== command.generation ||
    proof.candidateHead !== command.candidateHead ||
    proof.receipt.key !== command.key
  )
    return "evidence-mismatch";
  return undefined;
}

export const sameReceipt = Schema.toEquivalence(Receipt);
export function promotionOffer(
  state: ReleaseState,
  receipt: typeof Receipt.Type,
  evidence: typeof EvidenceId.Type,
  proof: typeof Evidence.Type,
  actor: ReleaseActor,
): Promote | undefined {
  const command: Promote = {
    action: "promote",
    key: receipt.key,
    evidence,
    candidateHead: proof.candidateHead,
    generation: state.generation,
  };
  if (
    !promotionRejection(command, proof, actor) &&
    sameReceipt(receipt, proof.receipt)
  )
    return command;
  return undefined;
}

const nextState = (
  state: ReleaseState,
  release: Omit<ReleaseState, "generation">,
) =>
  Schema.decodeEffect(State)({
    generation: state.generation + 1,
    ...release,
  }).pipe(Effect.mapError(() => ReleaseError.make({ reason: "unavailable" })));

/** Only a promotion fills this slot, so it always holds the generation before it. */
export function previousRelease(state: ReleaseState): Release | undefined {
  const { generation, previous, previousEvidence, currentEvidence } = state;
  if (!previous || !previousEvidence || !currentEvidence) return undefined;
  return {
    generation: Generation.make(generation - 1),
    artifactDigest: previous,
    evidence: previousEvidence,
  };
}
const rollbackTarget = Effect.fn("release.rollbackTarget")(function* (
  state: ReleaseState,
  { to }: Rollback,
) {
  const previous = previousRelease(state);
  const target =
    to === undefined || to === previous?.generation
      ? previous
      : to < state.generation
        ? yield* (yield* ReleaseChecks).release(to)
        : undefined;
  return target ?? (yield* ReleaseError.make({ reason: "no-rollback-target" }));
});

/** Call after decideRelease accepts the command. */
export const describeSwitch = (
  command: typeof ReleaseCommand.Type,
  by: typeof Principal.Type,
): typeof Switch.Type =>
  command.action === "promote"
    ? { action: "promote", by }
    : {
        action: "rollback",
        by,
        restored: command.to ?? Generation.make(command.generation - 1),
      };

/** The host must authenticate and authorise this principal for the requested action first. */
export const decideRelease = Effect.fn("release.decideRelease")(function* (
  state: ReleaseState,
  command: typeof ReleaseCommand.Type,
  actor: ReleaseActor,
) {
  yield* requireCurrentGeneration(state, command.generation);
  const checks = yield* ReleaseChecks;
  if (command.action === "promote") {
    const proof = yield* checks.evidence(command.evidence);
    const reason = promotionRejection(command, proof, actor);
    if (reason) return yield* ReleaseError.make({ reason });
    yield* checks.validateReceipt(proof.receipt);
    const current = proof.receipt.artifactDigest;
    if (isCurrentWithEvidence(state, current))
      return yield* ReleaseError.make({ reason: "already-current" });
    return yield* nextState(state, {
      current,
      currentEvidence: command.evidence,
      previous: state.currentEvidence ? state.current : null,
      ...(state.currentEvidence
        ? { previousEvidence: state.currentEvidence }
        : {}),
    });
  }

  const { artifactDigest, evidence } = yield* rollbackTarget(state, command);
  if (!evidence)
    return yield* ReleaseError.make({ reason: "no-rollback-target" });
  if (artifactDigest === state.current)
    return yield* ReleaseError.make({ reason: "already-current" });
  const proof = yield* checks.evidence(evidence);
  if (
    proof.receipt.artifactDigest !== artifactDigest ||
    proof.generation >= state.generation
  )
    return yield* ReleaseError.make({ reason: "evidence-mismatch" });
  if (!(yield* checks.verifyArtifact(artifactDigest)))
    return yield* ReleaseError.make({ reason: "unavailable" });
  // The release being left may be faulty, so a second rollback needs a target.
  return yield* nextState(state, {
    current: artifactDigest,
    currentEvidence: evidence,
    previous: null,
  });
});
