import { Schema } from "effect";

import { ChangeScope } from "../preview-plan/index.ts";
import { Generation, Receipt } from "../release/index.ts";
import { EnvironmentInput } from "./environment-contract.ts";
import { ServiceId } from "./environment-scope.ts";

export const Scope = Schema.Struct({
  ...ChangeScope.fields,
  serviceId: ServiceId,
  environment: Schema.Literals(["production", "staging", "preview"]),
  operation: EnvironmentInput.fields.operation,
});
export const Release = Schema.Struct({
  generation: Generation.check(Schema.isGreaterThan(0)),
  artifactDigest: Receipt.fields.artifactDigest,
});
export { Timestamp } from "./diagnostic-time.ts";
export const Role = Schema.Literals(["candidate", "serving"]);

export const Termination = Schema.Struct({
  reason: Schema.Literals(["OOMKilled", "Error", "Evicted", "Completed"]),
  exitCode: Schema.Int.check(Schema.isBetween({ minimum: 0, maximum: 255 })),
  restarts: Schema.Natural,
});
export const abnormalTermination = ({
  reason,
  exitCode,
}: typeof Termination.Type) => reason !== "Completed" || exitCode !== 0;
