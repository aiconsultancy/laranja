import { TrustedHost as Host } from "./hold-fixture.ts";

export { TrialProvider } from "./hold-fixture.ts";

// Test entry only. Dispatch verifies ahead of the subsequent policy read
// and SQLite transaction. The caller cannot select or supply either clock.
export class TrustedHost extends Host {
  protected override readonly verificationLeadMs = 90_000;
}
