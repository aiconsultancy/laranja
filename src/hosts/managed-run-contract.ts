import { Schema } from "effect";

import { CandidatePin, ManagedRecipe } from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import {
  ManagedExecution,
  ManagedTestResult,
  ManagedTestSetup,
} from "./managed-results.ts";

export const ManagedRun = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)).pipe(Schema.brand("ManagedRunId")),
  key: ManagedTestResult.fields.key,
  pin: CandidatePin,
});
export const ManagedRetry = Schema.Struct({
  run: ManagedRun,
  execution: ManagedExecution,
  operator: Principal,
  reason: Schema.Literal("timeout"),
  worker: Schema.Literal("stopped"),
  durationMs: ManagedTestResult.fields.durationMs.check(
    Schema.isGreaterThan(0),
  ),
  digest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
    Schema.brand("ManagedTimeoutDigest"),
  ),
});

// Pipeline reads never reserve a job. A pending row alone cannot establish
// dispatch, a running worker, a timeout or the cause of a missing report.
const [review, recipe] = ManagedRecipe.members;
const skipped = recipe.fields.steps.elements[0].fields.check.members[1];
const attempt = {
  runId: ManagedRun.fields.id,
  originHead: CandidatePin.fields.revision,
  match: Schema.Literals(["same-candidate", "matching-inputs"]),
  required: Schema.Boolean,
  previous: Schema.optionalKey(
    Schema.Struct({
      runId: ManagedRun.fields.id,
      reason: ManagedRetry.fields.reason,
      durationMs: ManagedRetry.fields.durationMs,
    }),
  ),
};
export const ManagedTestHistory = Schema.Struct({
  advisory: Schema.Literal(true),
  installationId: ManagedTestSetup.fields.installationId,
  serviceId: ManagedTestSetup.fields.serviceId,
  scope: CandidatePin.fields.scope,
  changeId: CandidatePin.fields.changeId,
  version: CandidatePin.fields.version,
  candidateId: CandidatePin.fields.candidateId,
  generation: CandidatePin.fields.generation,
  head: CandidatePin.fields.revision,
  test: Schema.Union([
    skipped,
    Schema.Struct({
      status: Schema.Literal("held"),
      reason: Schema.Literal("review"),
      reasons: review.fields.reasons,
    }),
    Schema.Struct({
      status: Schema.Literal("held"),
      reason: Schema.Literal("unreserved"),
      required: Schema.Boolean,
    }),
    Schema.Struct({
      ...attempt,
      status: Schema.Literal("waiting"),
      reason: Schema.Literal("awaiting-verified-result"),
    }),
    Schema.Struct({
      ...attempt,
      status: ManagedTestResult.fields.result,
      durationMs: ManagedTestResult.fields.durationMs,
    }),
  ]),
});
