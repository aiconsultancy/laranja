import { Schema } from "effect";

import { EvidenceId } from "../release/index.ts";
import { Version } from "./gateway-version.ts";
import { Deployment } from "./platform-receipts.ts";

export const IncidentEvidencePin = EvidenceId.pipe(
  Schema.brand("IncidentEvidencePin"),
);

// Only a witnessed fresh gateway, its first promotion and one recovery.
// These numbers never advance the held application's generation.
export const GatewayGeneration = Schema.Natural.check(
  Schema.isLessThanOrEqualTo(2),
).pipe(Schema.brand("GatewayGeneration"));
export const GatewaySelection = Schema.Struct({
  generation: GatewayGeneration,
  deployment: Deployment.fields.id,
  version: Version,
});

export const GatewayRecoveryHistory = Schema.Struct({
  installed: GatewaySelection,
  promoted: GatewaySelection,
  restored: GatewaySelection,
}).check(
  Schema.makeFilter(
    ({ installed, promoted, restored }) =>
      installed.generation === 0 &&
      promoted.generation === 1 &&
      restored.generation === 2 &&
      installed.version !== promoted.version &&
      restored.version === installed.version &&
      new Set([installed.deployment, promoted.deployment, restored.deployment])
        .size === 3,
  ),
);
