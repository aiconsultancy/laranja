import { TrustedHost as Host } from "./hold-fixture.ts";
import { heldApplicationTime, recordRecovery } from "./hold-reconcile.ts";
import { recoveryHoldKey } from "./host.ts";
import type { HoldFault } from "./runtime.ts";

export { TrialProvider } from "./hold-fixture.ts";

// Only this test entry can disturb the writer's SQLite records.
export class TrustedHost extends Host {
  declare readonly bindings: Host["bindings"] & { HOLD_FAULT: HoldFault };
  private failed = false;

  protected override readonly reconcile: typeof recordRecovery = (
    kv,
    ...args
  ) =>
    recordRecovery(
      {
        get: (name) => kv.get(name),
        put: (name, value) => {
          if (this.bindings.HOLD_FAULT === "readback-hold" && !this.failed) {
            this.failed = true;
            this.ctx.storage.kv.put(name, {});
          } else kv.put(name, value);
        },
      },
      ...args,
    );

  override fetch(request: Request) {
    if (new URL(request.url).pathname !== "/_hold") return super.fetch(request);
    const { kv } = this.ctx.storage;
    const time = kv.get("appliedAt");
    if (time === undefined || kv.get(recoveryHoldKey) !== undefined)
      return super.fetch(request);
    switch (this.bindings.HOLD_FAULT) {
      case "untimed-hold":
        kv.delete("appliedAt");
        break;
      case "invalid-hold":
        kv.put("appliedAt", "unknown");
        break;
      case "future-hold":
        kv.put("appliedAt", 9_999_999_999_999);
        break;
      case "stray-hold":
        kv.put(heldApplicationTime, time);
        break;
      case "readback-hold":
        return super.fetch(request);
    }
    return Promise.resolve(super.fetch(request)).then((response) => {
      // In the gateway rehearsal, restore the live time to isolate the held
      // checkpoint. The standalone hold test keeps the original loss.
      if (this.bindings.TRACE) kv.put("appliedAt", time);
      if (kv.get(heldApplicationTime) === null)
        response.headers.set("X-Test-Checkpoint", "null");
      return response;
    });
  }
}
