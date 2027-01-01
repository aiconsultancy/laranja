import { Schema } from "effect";

import { ChangeScope } from "../src/preview-plan/index.ts";
import { Generation, Receipt } from "../src/release/index.ts";

const ServiceId = Schema.String.check(
  Schema.isPattern(/^[a-z][a-z0-9-]{0,31}$/),
).pipe(Schema.brand("DiagnosticServiceId"));

export const Scope = Schema.Struct({
  ...ChangeScope.fields,
  serviceId: ServiceId,
  environment: Schema.Literals(["production", "staging", "preview"]),
  operation: Schema.String.check(
    Schema.isPattern(/^[a-z][a-z0-9-]{0,62}$/),
  ).pipe(Schema.brand("EnvironmentOperation")),
});
export const Release = Schema.Struct({
  generation: Generation.check(Schema.isGreaterThan(0)),
  artifactDigest: Receipt.fields.artifactDigest,
});
export const Timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("DiagnosticTimestamp"));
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
