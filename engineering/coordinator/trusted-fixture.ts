import type {
  DurableObjectState,
  DurableObjectNamespace,
} from "@cloudflare/workers-types";

import { TrustedHost as Host } from "./host.ts";
import type { TrustedBindings } from "./migration.ts";
import { trialProvider } from "./trial-provider.ts";
export { TrialProvider } from "./trial-provider.ts";

export class TrustedHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & {
      PROVIDER: DurableObjectNamespace;
    },
  ) {
    super(ctx, { ...bindings, PROVIDER: trialProvider(bindings.PROVIDER) });
  }
}
