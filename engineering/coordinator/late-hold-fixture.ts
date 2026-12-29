import { TrustedHost as Host } from "./hold-fixture.ts";

export { TrialProvider } from "./hold-fixture.ts";

// Test entry only. Advance the final SQLite check beyond the short grant
// or signed session, without delaying the client or accepting a caller clock.
export class TrustedHost extends Host {
  protected override readonly dispatchDelayMs = 90_000;
}
