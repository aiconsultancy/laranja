import type {
  DurableObjectState,
  DurableObjectNamespace,
} from "@cloudflare/workers-types";

import { trialProvider } from "./trial-provider.ts";
import { EnvironmentHost as Host } from "./worker.ts";
import type { Bindings } from "./worker.ts";
export { TrialProvider } from "./trial-provider.ts";

export class EnvironmentHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<Bindings, "PROVIDER"> & { PROVIDER: DurableObjectNamespace },
  ) {
    super(ctx, { ...bindings, PROVIDER: trialProvider(bindings.PROVIDER) });
  }
}
