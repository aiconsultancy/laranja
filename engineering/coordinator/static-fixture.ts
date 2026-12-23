import { Effect, Schema } from "effect";

import { bundleDigest, hash } from "../../src/hosts/import-site.ts";
import {
  decideRelease,
  Evidence,
  EvidenceId,
  Generation,
  Principal,
  type ReleaseActor,
  ReleaseChecks,
  ReleaseCommand,
  ReleaseError,
  State,
  sameReceipt,
} from "../../src/release/index.ts";
import { Environment } from "./environment.ts";
import { approve, request, type Input } from "./fixture.ts";

const verifier = Principal.make(approve.actor);
export const promoter = {
  principal: Principal.make(request.actor),
  canVerify: (id: typeof Principal.Type) => id === verifier,
};

// Hash the same encoded evidence and static bundle format as the gateway.
const site = Effect.fnUntraced(function* (
  name: string,
  generation: typeof Generation.Type,
) {
  const html = new TextEncoder().encode("<p>" + name + "</p>");
  const digest = bundleDigest(html, null);
  const head = hash(name).slice(0, 40);
  const proof = yield* Schema.decodeEffect(Evidence)({
    action: "register",
    generation,
    candidateHead: head,
    verifier,
    receipt: {
      changeId: "example",
      version: 1,
      proposalDigest: hash("proposal"),
      head,
      root: ".",
      key: hash("preview-" + name).slice(0, 32),
      artifactDigest: digest,
      expires: 1000,
    },
  });
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Evidence))(
    proof,
  );
  const fact = yield* staticProof(encoded);
  return { proof, evidence: fact.id, fact, digest, html };
});
export type Site = Effect.Success<ReturnType<typeof site>>;

type Promote = Extract<typeof ReleaseCommand.Type, { action: "promote" }>;
export const staticPlan = Effect.fnUntraced(function* (
  command: Promote,
  release: typeof Evidence.Type.receipt.artifactDigest,
) {
  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(ReleaseCommand),
  )(command);
  return {
    kind: "static",
    id: hash(encoded),
    release,
    evidence: command.evidence,
  } satisfies Input["plan"];
});

// Derive the authorised command independently from the archived bytes.
export const staticProof = Effect.fnUntraced(function* (bytes: string) {
  const proof = yield* Schema.decodeEffect(Schema.fromJsonString(Evidence))(
    bytes,
    { onExcessProperty: "error" },
  );
  const id = EvidenceId.make(hash(bytes));
  const release = proof.receipt.artifactDigest;
  const promotion = yield* staticPlan(
    {
      action: "promote",
      key: proof.receipt.key,
      candidateHead: proof.candidateHead,
      generation: proof.generation,
      evidence: id,
    },
    release,
  );
  return {
    id,
    generation: proof.generation,
    release,
    verifier: proof.verifier,
    promotionId: promotion.id,
  };
});

export const history = Effect.fnUntraced(function* (
  base:
    | "empty"
    | "admitted"
    | "legacy"
    | "unverified"
    | "verified" = "admitted",
  retainedBytes: "available" | "missing" = "available",
) {
  const retained = yield* site("retained", Generation.make(15));
  const serving = yield* site("serving", Generation.make(16));
  const generation = Generation.make(base === "empty" ? 0 : request.generation);
  const candidate = yield* site(
    base === "verified" ? "serving" : "candidate",
    generation,
  );
  const state = yield* Schema.decodeEffect(State)({
    generation,
    current:
      base === "empty"
        ? null
        : base === "unverified"
          ? candidate.digest
          : serving.digest,
    previous: base === "empty" ? null : retained.digest,
    ...(base === "admitted" || base === "verified"
      ? {
          currentEvidence: serving.evidence,
          previousEvidence: retained.evidence,
        }
      : {}),
  });
  const sites = [retained, serving, candidate];
  const bytes = retainedBytes === "available" ? sites : [serving, candidate];
  const intact = (digest: Site["digest"]) =>
    bytes.some((s) => bundleDigest(s.html, null) === digest);
  const checks = ReleaseChecks.of({
    evidence: (id) => {
      const match = sites.find((s) => s.evidence === id);
      return match
        ? Effect.succeed(match.proof)
        : Effect.fail(ReleaseError.make({ reason: "evidence-missing" }));
    },
    validateReceipt: (receipt) =>
      sameReceipt(receipt, candidate.proof.receipt) &&
      intact(receipt.artifactDigest)
        ? Effect.void
        : Effect.fail(ReleaseError.make({ reason: "receipt-mismatch" })),
    verifyArtifact: (digest) => Effect.succeed(intact(digest)),
  });
  const decide = (
    state: typeof State.Type,
    command: typeof ReleaseCommand.Type,
    actor: ReleaseActor = promoter,
  ) =>
    decideRelease(state, command, actor).pipe(
      Effect.provideService(ReleaseChecks, checks),
    );

  const promote = {
    action: "promote",
    key: candidate.proof.receipt.key,
    evidence: candidate.evidence,
    candidateHead: candidate.proof.candidateHead,
    generation,
  } satisfies typeof ReleaseCommand.Type;
  const rollback = {
    action: "rollback",
    generation,
  } satisfies typeof ReleaseCommand.Type;

  const promotionPlan = (command: Promote) =>
    staticPlan(command, candidate.digest);
  const reserve = {
    ...request,
    plan: yield* promotionPlan(promote),
    action: {
      ...request.action,
      proof: candidate.fact,
    },
    generation: promote.generation,
    operation: "promotion-" + (promote.generation + 1),
  } satisfies Input;

  function recovery(command: typeof rollback, target: Site) {
    return {
      ...request,
      operation: "rollback-" + command.generation,
      generation: command.generation,
      plan: {
        kind: "static",
        release: target.digest,
        evidence: target.evidence,
        id: target.evidence,
      },
      action: {
        _tag: "Rollback",
        artifactVerified: intact(target.digest),
        proof: target.fact,
      },
    } satisfies Input;
  }
  return {
    state,
    retained,
    serving,
    candidate,
    decide,
    promote,
    rollback,
    reserve,
    recovery,
    promotionPlan,
    rollbackRequest: recovery(rollback, retained),
  };
});

// Preserve the original pointer. Project only evidence-backed recovery targets.
export function shadow(state: typeof State.Type) {
  return Schema.decodeEffect(Environment.definition.state)({
    _tag: "idle",
    staticScope: request.scope,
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
  });
}
