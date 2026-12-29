import { Schema } from "effect";

import { Environment } from "./environment.ts";
import {
  decisionKey,
  dispatchKey,
  HoldRecord,
  reconciliationKey,
} from "./hold-contract.ts";
import { TrustedHost as Host } from "./hold-fixture.ts";
import { heldApplicationTime, recordRecovery } from "./hold-reconcile.ts";
import { recoveryHoldKey } from "./host.ts";
import { JournalEntry, reconcileKey } from "./journal.ts";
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
    const path = new URL(request.url).pathname;
    const { kv } = this.ctx.storage;
    const fault = this.bindings.HOLD_FAULT;
    if (
      fault === "early incident" ||
      fault === "later application" ||
      fault === "later null" ||
      fault === "inconsistent live" ||
      fault === "inconsistent evidence" ||
      fault === "inconsistent executing" ||
      fault === "inconsistent failed" ||
      fault === "early cancellation" ||
      fault === "orphan successor" ||
      fault === "orphan reconciliation" ||
      fault === "orphan rollback" ||
      fault === "orphan refresh" ||
      fault === "still future" ||
      fault === "untimed observation" ||
      fault === "contradictory time" ||
      fault === "orphan before approval" ||
      fault === "missing journal" ||
      fault === "stray reconciliation" ||
      fault === "orphan import" ||
      fault === "noninitial writer"
    ) {
      if (path !== "/_approve-recovery" && path !== "/_dispatch-recovery")
        return super.fetch(request);
      // Inject once per phase. On restart exercise the original damage.
      const marker = "fixture:injected:" + path;
      if (kv.get(marker) === undefined) {
        kv.put(marker, true);
        if (fault === "orphan import") kv.put("handover:receipt:import", {});
        const hold = kv.get(recoveryHoldKey);
        if (fault === "still future") kv.put("appliedAt", 9_999_999_999_999);
        if (fault === "orphan reconciliation")
          kv.put("recovery:reconcile:unseen", {});
        if (fault === "orphan rollback")
          kv.put("recovery:resume-rollback:unseen", {});
        if (fault === "orphan refresh") kv.put("refresh:unseen", {});
        if (fault === "orphan successor") {
          const successor = kv.get("state");
          if (
            !Schema.is(Environment.definition.state.cases.reserved)(successor)
          )
            throw new Error("expected successor");
          kv.put(reconcileKey(successor), {});
        }
        if (fault === "early cancellation") {
          const name = "Cancel:control";
          const entry = kv.get(name);
          if (
            !Schema.is(Schema.toEncoded(JournalEntry))(entry) ||
            !entry.authority
          )
            throw new Error("expected cancellation");
          kv.put(name, {
            ...entry,
            authority: { ...entry.authority, expires: 1 },
          });
        }
        if (fault === "orphan before approval") kv.put(reconciliationKey, {});
        if (
          (fault === "untimed observation" || fault === "contradictory time") &&
          Schema.is(HoldRecord)(hold)
        ) {
          const name = "Observe:" + hold.order.target.operation;
          const entry = kv.get(name);
          if (
            !Schema.is(Schema.toEncoded(JournalEntry))(entry) ||
            entry.input.action._tag !== "Observe"
          )
            throw new Error("expected observation");
          const { observedAt: _, ...action } = entry.input.action;
          if (fault === "contradictory time") {
            const time = entry.input.action.observedAt;
            if (time === undefined)
              throw new Error("expected timed observation");
            kv.put(heldApplicationTime, null);
            kv.put("appliedAt", time + 1);
          } else kv.put(name, { ...entry, input: { ...entry.input, action } });
        }
        if (path === "/_dispatch-recovery" && Schema.is(HoldRecord)(hold)) {
          if (fault === "later application" || fault === "later null") {
            // Model an older decision whose application was acknowledged
            // after the owner's failure checkpoint but before the stop.
            kv.put("appliedAt", hold.recordedAt);
            kv.put(
              heldApplicationTime,
              fault === "later null" ? null : hold.recordedAt,
            );
          }
          if (fault === "missing journal") kv.delete("order:1");
          if (fault.startsWith("inconsistent ")) {
            const state = kv.get("state");
            if (
              !Schema.is(Environment.definition.state)(state) ||
              (fault === "inconsistent executing") !==
                (state._tag === "executing") ||
              (fault === "inconsistent failed") !== (state.failed === true)
            )
              throw new Error("unexpected application phase");
            kv.put("state", {
              ...state,
              [fault === "inconsistent live" ||
              fault === "inconsistent executing"
                ? "live"
                : "liveEvidence"]: "f".repeat(64),
            });
          }
          if (fault === "stray reconciliation") kv.put(reconciliationKey, {});
        }
        if (fault === "noninitial writer")
          kv.put("original", {
            generation: 1,
            current: "c".repeat(64),
            previous: null,
          });
      }
      return Promise.resolve(super.fetch(request)).then((response) => {
        if (kv.get(decisionKey) === undefined)
          response.headers.set("X-Test-Approval", "empty");
        if (kv.get(dispatchKey) === undefined)
          response.headers.set("X-Test-Dispatch", "empty");
        return response;
      });
    }
    if (path !== "/_hold") {
      if (
        fault === "missing-live-hold" &&
        [
          "/_approve-recovery",
          "/_dispatch-recovery",
          "/_reconcile-recovery",
          "/_recovery-status",
        ].includes(path) &&
        kv.get("appliedAt") !== undefined
      )
        throw new Error("unexpected recovered time");
      return super.fetch(request);
    }
    const time = kv.get("appliedAt");
    if (time === undefined || kv.get(recoveryHoldKey) !== undefined)
      return super.fetch(request);
    switch (fault) {
      case "missing-live-hold":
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
      // Usually restore the live time to isolate the held checkpoint.
      // The missing-live case keeps it absent through recovery and restart.
      if (this.bindings.TRACE && fault !== "missing-live-hold")
        kv.put("appliedAt", time);
      if (kv.get(heldApplicationTime) === null)
        response.headers.set("X-Test-Checkpoint", "null");
      return response;
    });
  }
}
