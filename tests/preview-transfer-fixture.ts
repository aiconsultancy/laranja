import { Context, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { ManagedPreviewCatalog } from "../src/hosts/managed-preview.ts";
import { verified } from "../src/hosts/preview-receipt.ts";
import { RevocationTrial } from "../src/hosts/preview-revocation.ts";
import { Bundle } from "../src/hosts/release.ts";
import {
  Build,
  CandidatePin,
  Change,
  currentSelection,
  PlanError,
  PreviewReceipt,
} from "../src/preview-plan/index.ts";

const { account, worker } = RevocationTrial.fields.context.fields;
const { previewId, backend, storeId } = RevocationTrial.fields.retired.fields;
const Registration = Schema.Struct({
  ...ManagedPreviewCatalog.fields.target.fields,
  account,
  worker,
  previewId,
  bindings: Schema.Struct({ backend, storeId }),
});
const digests = {
  moduleDigest: Build.fields.moduleDigest,
  artifactDigest: PreviewReceipt.fields.artifactDigest,
};
export const TransferApproval = Schema.Struct({
  change: Change,
  source: Registration,
  destination: Registration,
  ...digests,
});
type Approval = typeof TransferApproval.Type;
// Two independently padded base64 strings. verified checks canonical
// encoding and the exact combined 2 MiB limit after decoding.
const maxEncodedAssets = 4 * (Math.ceil((2 * 1024 * 1024) / 3) + 1);
const Readback = Schema.Struct({
  registration: Registration,
  ...digests,
  module: Schema.Uint8Array.check(
    Schema.makeFilter(
      (bytes) => bytes.byteLength > 0 && bytes.byteLength <= 4 * 1024 * 1024,
    ),
  ),
  assets: Bundle.check(
    Schema.makeFilter(
      ({ html, css }) => html.length + (css?.length ?? 0) <= maxEncodedAssets,
    ),
  ),
});
const Tested = Schema.Struct({
  ...Readback.fields,
  verdict: Schema.Literal("passed"),
});

// Three independent records under one operator fence. No upload, compiler,
// test runner or grant is available to the evidence check.
type Read = Effect.Effect<unknown, PlanError>;
export class TransferHost extends Context.Service<
  TransferHost,
  {
    readonly approvedNonProduction: Read;
    readonly tested: Read;
    readonly observed: Read;
  }
>()("laranja/tests/TransferHost") {}

const strict = { onExcessProperty: "error" } as const;
const mismatch = () => PlanError.make({ phase: "mismatch" });
const invalid = () => PlanError.make({ phase: "evidence" });
const sameRegistration = Schema.toEquivalence(Registration);
const samePin = Schema.toEquivalence(CandidatePin);
const sameApproval = Schema.toEquivalence(TransferApproval);
const sameAssets = Schema.toEquivalence(Bundle);

function separate({ source, destination }: Approval) {
  return (
    source.account !== destination.account &&
    source.operation !== destination.operation &&
    source.origin !== destination.origin &&
    source.previewId !== destination.previewId &&
    source.bindings.backend !== destination.bindings.backend &&
    source.bindings.storeId !== destination.bindings.storeId
  );
}

const readApproval = Effect.fnUntraced(function* (read: Read) {
  const approval = yield* Schema.decodeUnknownEffect(TransferApproval)(
    yield* read,
    strict,
  ).pipe(Effect.mapError(invalid));
  const { change, source, destination } = approval;
  const selection = currentSelection(change);
  if (
    !selection ||
    !samePin(selection.pin, source.pin) ||
    !samePin(source.pin, destination.pin) ||
    source.serviceId !== destination.serviceId ||
    !separate(approval)
  )
    return yield* mismatch();
  return approval;
});

function compare(
  expected: Approval,
  target: typeof Registration.Type,
  actual: typeof Readback.Type,
) {
  return (
    sameRegistration(target, actual.registration) &&
    actual.moduleDigest === expected.moduleDigest &&
    actual.artifactDigest === expected.artifactDigest &&
    hash(actual.module) === expected.moduleDigest &&
    verified(actual.assets, expected.artifactDigest) !== undefined
  );
}

export const compareTransfer = Effect.gen(function* () {
  const host = yield* TransferHost;
  const approved = yield* readApproval(host.approvedNonProduction);
  const tested = yield* Schema.decodeUnknownEffect(Tested)(
    yield* host.tested,
    strict,
  ).pipe(Effect.mapError(invalid));
  if (!compare(approved, approved.source, tested)) return yield* mismatch();
  const module = Buffer.from(tested.module);
  const observed = yield* Schema.decodeUnknownEffect(Readback)(
    yield* host.observed,
    strict,
  ).pipe(Effect.mapError(invalid));
  if (
    !compare(approved, approved.destination, observed) ||
    !module.equals(observed.module) ||
    !sameAssets(tested.assets, observed.assets) ||
    !sameApproval(approved, yield* readApproval(host.approvedNonProduction))
  )
    return yield* mismatch();
  const { source, destination, moduleDigest, artifactDigest } = approved;
  const {
    scope,
    changeId,
    version,
    proposalDigest,
    candidateId,
    generation,
    revision,
  } = source.pin;
  return {
    advisory: true,
    scope,
    changeId,
    version,
    proposalDigest,
    candidateId,
    generation,
    revision,
    serviceId: source.serviceId,
    source: source.operation,
    destination: destination.operation,
    moduleDigest,
    artifactDigest,
  } as const;
});
