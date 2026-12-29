import { type DateTime, Effect, Schema } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import { Policy } from "./access.ts";
import {
  changeStreamId,
  receiptMatchesPin,
  selectedPinDigest,
} from "./change-coordinator.ts";
import {
  inspectIntegratedMain,
  MainPin,
  IntegratedInputs,
} from "./integrated-stamp.ts";
import {
  PlatformApproval,
  PlatformEvidence,
  PlatformTarget,
  platformTarget,
  verifyPlatformEvidence,
} from "./platform-evidence.ts";
import { SelfManifest } from "./platform-receipts.ts";
import { evidenceCodec } from "./release-evidence.ts";

// Independently retained inputs for one historical comparison. Only the
// operator can authenticate the approval, selection, merge and reports.
export const PlatformStampRecord = Schema.Struct({
  main: MainPin,
  approved: PlatformApproval,
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  preview: CandidatePin,
  evidence: Schema.NonEmptyString,
});

const strict = { onExcessProperty: "error" } as const;
const refused = () => PlanError.make({ phase: "evidence" });
const samePin = Schema.toEquivalence(CandidatePin);
const sameTarget = Schema.toEquivalence(PlatformTarget);
const sameMain = Schema.toEquivalence(MainPin);
const encodeManifest = Schema.encodeEffect(Schema.fromJsonString(SelfManifest));

const selectedTarget = Effect.fnUntraced(function* (
  saved: typeof PlatformStampRecord.Type,
) {
  const { main, approved, preview, evidence } = saved;
  const { candidate } = main.inputs.subject;
  const { scope } = candidate;
  const { receipt, selection } = yield* Schema.decodeEffect(evidenceCodec)(
    evidence,
    strict,
  );
  if (
    !preview.source ||
    !candidate.source ||
    !samePin(candidate, {
      ...preview,
      source: { ...preview.source, ref: candidate.source.ref },
      base: candidate.base,
      revision: candidate.revision,
    }) ||
    !receiptMatchesPin(receipt, preview) ||
    !selection ||
    selection.streamId !== changeStreamId(saved, scope, candidate.changeId) ||
    selection.candidateId !== preview.candidateId ||
    selection.generation !== preview.generation ||
    selection.pinDigest !== (yield* selectedPinDigest(preview))
  )
    return yield* refused();

  const target = yield* platformTarget(
    [scope.organizationId, scope.projectId, "production"].join("/"),
    evidence,
  );
  if (
    !sameTarget(target, approved.target) ||
    target.candidateHead !== candidate.revision ||
    main.inputs.plan !== IntegratedInputs.fields.plan.make(approved.approval)
  )
    return yield* refused();
  return target;
});

// Compare both completed receipts at the operator's capture time. Never
// accept a caller's stamp, issue an approval, or change the live writer.
export const comparePlatformStamp = Effect.fn("platform.compareStamp")(
  function* (record: unknown, reports: unknown, capturedAt: DateTime.Utc) {
    const saved = yield* Schema.decodeUnknownEffect(PlatformStampRecord)(
      record,
      strict,
    );
    const { main, approved } = saved;
    const target = yield* selectedTarget(saved);
    const data = yield* Schema.decodeUnknownEffect(PlatformEvidence)(
      reports,
      strict,
    );
    const release = yield* verifyPlatformEvidence(
      data,
      target,
      approved.installation,
      capturedAt,
    );
    const pair = main.inputs.pair;
    if (
      !pair ||
      release.approval !== approved.approval ||
      release.gateway.phase !== "observed" ||
      release.runner.phase !== "activated" ||
      data.manifest !== (yield* encodeManifest(pair))
    )
      return yield* refused();
    const stamp = yield* inspectIntegratedMain;
    if (stamp.status !== "stamped" || !sameMain(main, stamp))
      return yield* refused();
    return {
      advisory: true,
      release,
      history: stamp.history,
      reviews: stamp.reviews,
    } as const;
  },
  (effect) =>
    effect.pipe(
      Effect.mapError(refused),
      Effect.catchDefect(() => Effect.fail(refused())),
    ),
);
