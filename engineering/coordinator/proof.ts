import type { R2Bucket, R2ObjectBody } from "@cloudflare/workers-types";
import { Effect, Schema, type SchemaAST } from "effect";

import type { changeAuthority } from "../../src/hosts/access.ts";
import { releaseSelection } from "../../src/hosts/change-coordinator.ts";
import { validateReceipt, verified } from "../../src/hosts/preview-receipt.ts";
import {
  evidenceCodec,
  evidencePath,
  sameSelection,
} from "../../src/hosts/release-evidence.ts";
import { Bundle } from "../../src/hosts/release.ts";
import {
  Evidence,
  EvidenceId,
  Receipt,
  ReleaseCommand,
  sameReceipt,
  type State,
} from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Generation, type Scope } from "./environment.ts";

// The trusted importer replaces this record as the current candidate changes.
// Evidence and artefacts are archived immutably under their content digests.
export const ActiveCandidate = Schema.Struct({
  scope: Target.fields.scope,
  generation: Generation,
  receipt: Receipt,
  currentHead: Evidence.fields.candidateHead,
  evidence: EvidenceId,
  compatible: Schema.Boolean,
});

export const activeCandidateKey = (scope: typeof Scope.Type) =>
  `${scope}/proof/current`;
export const verifiedEvidenceKey = (
  scope: typeof Scope.Type,
  evidence: typeof EvidenceId.Type,
) => `${scope}/proof/evidence/${evidence}`;
export const staticArtifactKey = (
  scope: typeof Scope.Type,
  digest: typeof Receipt.Type.artifactDigest,
) => `${scope}/proof/bundles/${digest}/index.html`;

export class CandidateProofError extends Schema.TaggedError<CandidateProofError>()(
  "CandidateProofError",
  {
    reason: Schema.Literals([
      "missing",
      "invalid",
      "stale",
      "expired",
      "incompatible",
      "unavailable",
    ]),
  },
) {}

interface CandidateBucket {
  get(
    key: Parameters<R2Bucket["get"]>[0],
  ): Promise<Pick<R2ObjectBody, "size" | "arrayBuffer"> | null>;
}

const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const decodeActive = Schema.decodeEffect(
  Schema.fromJsonString(ActiveCandidate),
  strict,
);
const decodeEvidence = Schema.decodeEffect(evidenceCodec, strict);
const encodeCommand = Schema.encodeEffect(
  Schema.fromJsonString(ReleaseCommand),
  strict,
);
const encodeHex = Schema.encodeEffect(Schema.Uint8ArrayFromHex);
const samePlan = Schema.toEquivalence(Target.fields.plan);
const failure = (reason: CandidateProofError["reason"]) =>
  CandidateProofError.make({ reason });
const invalid = () => failure("invalid");
const unavailable = () => failure("unavailable");

function attempt<A>(run: () => Promise<A>) {
  return Effect.tryPromise({ try: run, catch: unavailable });
}

export function sha256(bytes: ArrayBuffer | string) {
  return attempt(() =>
    crypto.subtle.digest(
      "SHA-256",
      typeof bytes === "string" ? new TextEncoder().encode(bytes) : bytes,
    ),
  ).pipe(
    Effect.flatMap((digest) => encodeHex(new Uint8Array(digest))),
    Effect.mapError(unavailable),
  );
}

const readBytes = Effect.fnUntraced(function* (
  bucket: CandidateBucket,
  key: string,
  limit: number,
) {
  const entry = yield* attempt(() => bucket.get(key));
  if (!entry) return yield* failure("missing");
  if (entry.size <= 0 || entry.size > limit) return yield* invalid();
  const bytes = yield* attempt(() => entry.arrayBuffer());
  if (bytes.byteLength !== entry.size) return yield* invalid();
  return bytes;
});

function utf8(bytes: ArrayBuffer) {
  return Effect.try({
    try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
    catch: invalid,
  });
}

type Promote = Extract<typeof ReleaseCommand.Type, { action: "promote" }>;
export const staticPlan = Effect.fnUntraced(function* (
  command: Promote,
  release: typeof Receipt.Type.artifactDigest,
) {
  const encoded = yield* encodeCommand(command).pipe(Effect.mapError(invalid));
  const id = yield* sha256(encoded);
  return {
    kind: "static",
    id: Target.fields.plan.fields.id.make(id),
    release: Target.fields.plan.fields.release.make(release),
    evidence: command.evidence,
  } satisfies typeof Target.fields.plan.Type;
});

function proofPlan(
  proof: typeof Evidence.Type,
  evidence: typeof EvidenceId.Type,
) {
  return staticPlan(
    {
      action: "promote",
      key: proof.receipt.key,
      candidateHead: proof.candidateHead,
      generation: proof.generation,
      evidence,
    },
    proof.receipt.artifactDigest,
  );
}

function proofFact(
  proof: typeof Evidence.Type,
  plan: Effect.Success<ReturnType<typeof staticPlan>>,
) {
  return {
    id: plan.evidence,
    generation: Generation.make(proof.generation),
    release: proof.receipt.artifactDigest,
    verifier: proof.verifier,
    promotionId: plan.id,
  };
}

export const staticProof = Effect.fnUntraced(function* (body: string) {
  const proof = yield* decodeEvidence(body).pipe(Effect.mapError(invalid));
  const id = EvidenceId.make(yield* sha256(body));
  return proofFact(proof, yield* proofPlan(proof, id));
});

const maxRecordBytes = 64 * 1024;
const maxArtifactBytes = 2 * 1024 * 1024;

// Scoped sites read the gateway's original bytes and live journal in STORE.
// CONTROL supplies only the trusted integration nomination, never a selection.
interface HostedSite {
  readonly store: R2Bucket;
  readonly actor: ReturnType<typeof changeAuthority>;
}
export const verifyCandidate = Effect.fn("coordinator.verifyCandidate")(
  function* (
    bucket: CandidateBucket,
    target: typeof Target.Type,
    now: number,
    hosted?: HostedSite,
  ) {
    const { scope } = target;
    const currentBytes = yield* readBytes(
      bucket,
      activeCandidateKey(scope),
      maxRecordBytes,
    );
    const current = yield* utf8(currentBytes).pipe(
      Effect.flatMap(decodeActive),
      Effect.mapError(invalid),
    );
    if (current.scope !== scope || !Number.isSafeInteger(now) || now < 0)
      return yield* invalid();
    if (current.generation !== target.generation)
      return yield* failure("stale");
    if (current.receipt.expires <= now) return yield* failure("expired");
    if (!current.compatible) return yield* failure("incompatible");

    const archived = yield* readBytes(
      hosted?.store ?? bucket,
      hosted
        ? evidencePath(current.evidence)
        : verifiedEvidenceKey(scope, current.evidence),
      maxRecordBytes,
    );
    if ((yield* sha256(archived)) !== current.evidence) return yield* invalid();
    const proof = yield* utf8(archived).pipe(
      Effect.flatMap(decodeEvidence),
      Effect.mapError(invalid),
    );
    if (
      Generation.make(proof.generation) !== current.generation ||
      proof.candidateHead !== current.currentHead
    )
      return yield* failure("stale");
    if (!sameReceipt(proof.receipt, current.receipt)) return yield* invalid();

    const plan = yield* proofPlan(proof, current.evidence);
    if (!samePlan(plan, target.plan)) return yield* invalid();
    if (hosted) {
      const project = hosted.actor.changeScope;
      if (
        !project ||
        scope !==
          [project.organizationId, project.projectId, "production"].join("/") ||
        !proof.selection
      )
        return yield* invalid();
      yield* validateReceipt(hosted.store, current.receipt).pipe(
        Effect.mapError(invalid),
      );
    } else {
      if (proof.selection) return yield* invalid();
      const artifact = yield* readBytes(
        bucket,
        staticArtifactKey(scope, current.receipt.artifactDigest),
        maxArtifactBytes,
      );
      const htmlDigest = yield* sha256(artifact);
      const bundleDigest = yield* sha256(`index.html ${htmlDigest}\n`);
      if (bundleDigest !== current.receipt.artifactDigest)
        return yield* invalid();
    }
    // The mutable import may have moved during the two archive reads.
    const latest = yield* readBytes(
      bucket,
      activeCandidateKey(scope),
      maxRecordBytes,
    );
    if ((yield* utf8(latest)) !== (yield* utf8(currentBytes)))
      return yield* failure("stale");
    if (hosted) {
      const selected = yield* releaseSelection(
        hosted.store,
        hosted.actor,
        current.receipt,
      ).pipe(Effect.mapError(invalid));
      if (!selected || !sameSelection(selected, proof.selection))
        return yield* failure("stale");
    }
    return {
      ...proofFact(proof, plan),
      expires: current.receipt.expires,
      ...(proof.selection ? { selection: proof.selection } : {}),
    };
  },
);

// Recovery checks the previously admitted bytes and immutable proof. It
// does not require the old preview or its selection to remain active.
const pilotBundle = Schema.fromJsonString(Bundle);
const verifyBundle = Effect.fnUntraced(function* (
  bucket: CandidateBucket,
  digest: typeof Receipt.Type.artifactDigest,
) {
  const asset = yield* readBytes(bucket, "assets/" + digest, 3 * 1024 * 1024);
  const bundle = yield* utf8(asset).pipe(
    Effect.flatMap(Schema.decodeEffect(pilotBundle, strict)),
    Effect.mapError(invalid),
  );
  if (!verified(bundle, digest)) return yield* invalid();
});

export const verifyRetained = Effect.fn("coordinator.verifyRetained")(
  function* (
    bucket: CandidateBucket,
    release:
      | typeof Target.Type.plan.release
      | typeof Receipt.Type.artifactDigest,
    id: typeof EvidenceId.Type | undefined,
    generation: typeof Generation.Type | typeof State.Type.generation,
  ) {
    const digest = yield* Schema.decodeEffect(Receipt.fields.artifactDigest)(
      release,
    ).pipe(Effect.mapError(invalid));
    if (!id) return yield* invalid();
    const bytes = yield* readBytes(bucket, evidencePath(id), maxRecordBytes);
    if ((yield* sha256(bytes)) !== id) return yield* invalid();
    const evidence = yield* staticProof(yield* utf8(bytes));
    if (
      evidence.id !== id ||
      evidence.release !== digest ||
      evidence.generation >= generation
    )
      return yield* invalid();
    yield* verifyBundle(bucket, digest);
    return evidence;
  },
);

export const verifyPilot = Effect.fn("coordinator.verifyPilot")(function* (
  bucket: CandidateBucket,
  pointer: typeof State.Type,
) {
  for (const [digest, id] of [
    [pointer.current, pointer.currentEvidence],
    [pointer.previous, pointer.previousEvidence],
  ] as const) {
    if (!digest) {
      if (id) return yield* invalid();
      continue;
    }
    if (!id) yield* verifyBundle(bucket, digest);
    else yield* verifyRetained(bucket, digest, id, pointer.generation);
  }
});
