import { Schema } from "effect";

import { sha } from "../src/hosts/build.ts";
import { Timestamp } from "../src/hosts/diagnostic-time.ts";
import {
  operatorCheckpoint,
  recoveryWindow,
  type OperatorClock,
} from "../src/hosts/environment-clock.ts";
import { HeldGateway } from "../src/hosts/environment-contract.ts";

const version = "735fb9da-1193-468e-9353-ba326564916b";
export const heldGateway = Schema.decodeSync(HeldGateway)({
  scope: "studio/welcome/production",
  operation: "publish-welcome",
  generation: 1,
  current: sha("welcome"),
  evidence: sha("welcome evidence"),
  planId: sha("welcome plan"),
  incidentEvidence: sha("owner sign-in failed"),
  recordedAt: 1797603660000,
  gateway: {
    installed: {
      generation: 0,
      version,
      deployment: "691de03c-b793-485b-97fd-64178d84da0b",
    },
    promoted: {
      generation: 1,
      version: "acd8cb01-595e-41d7-9bae-41fab46621a5",
      deployment: "16ec9a52-6518-41dd-9b26-c1309acb8002",
    },
    restored: {
      generation: 2,
      version,
      deployment: "77bf8e87-35df-4967-9680-8d06ff8118af",
    },
  },
  writes: "held",
  next: "independent-review",
  actions: [],
});

export function heldWindow(
  clock: OperatorClock,
  authorized: () => boolean = () => true,
) {
  const checkpoint = operatorCheckpoint(clock);
  return recoveryWindow(
    clock,
    checkpoint,
    Timestamp.make(checkpoint.wall + 60_000),
    authorized,
  );
}
