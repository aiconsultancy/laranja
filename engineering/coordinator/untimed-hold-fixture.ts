import { TrustedHost as Host } from "./hold-fixture.ts";

export { TrialProvider } from "./hold-fixture.ts";

// Simulate legacy acknowledgement loss after delivery. Only the test
// entry can inject this fault. Ordinary writes must still be fenced.
export class TrustedHost extends Host {
  override fetch(request: Request) {
    if (new URL(request.url).pathname === "/_hold")
      this.ctx.storage.kv.delete("appliedAt");
    return super.fetch(request);
  }
}
