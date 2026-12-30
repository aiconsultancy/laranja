import { expect, test } from "bun:test";

import { Clock, Effect, Option, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import {
  activate,
  activateSite,
  backup,
  parties,
  deliverAfterActivate,
  restore,
  covered,
  decodeRecord,
  drill,
  execution,
  inspect,
  pause,
  restorePaused,
} from "./approval-site-fixture.ts";
import { refreshKey } from "./authority.ts";
import { Target } from "./delivery.ts";
import {
  approvalKey,
  Confirmation,
  reopeningAttemptsKey,
  reopeningKey,
} from "./handover-approval.ts";
import { Authority, JournalEntry, reconcileKey } from "./journal.ts";
import { reopenPilot } from "./reopening.ts";
import { restoreOrderKey } from "./restore-close.ts";
import {
  human as operator,
  scope,
  observer,
  reviewer,
  runner,
} from "./signed-fixture.ts";

test.each(["attempt", "confirmation", "earlier attempt", "repeat stamp"])(
  "a contradictory Restore cannot be renewed or completed (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        yield* site.stage(restorePaused);
        const fence = yield* site.readRelease;
        const key = scope + "/approval-fault";
        yield* site.put(
          key,
          fault === "confirmation" ? "lose-reopening" : "fail-reopening",
        );
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        const { storage } = yield* site.snapshot;
        const admitted = yield* decodeRecord(
          storage["handover:execution:" + pin],
        );
        const changed = {
          ...admitted,
          authority: {
            ...admitted.authority,
            expires: admitted.authority.expires - 1,
          },
        };
        const approvals =
          fault === "earlier attempt"
            ? [{ ...admitted, approvedAt: admitted.approvedAt - 1 }]
            : fault === "repeat stamp"
              ? [admitted, admitted]
              : [changed];
        // An existing later approval cannot mask damage to the old attempt.
        expect((yield* site.approve(pin)).status).toBe(200);
        const latest = (yield* site.snapshot).storage[
          approvalKey(admitted.digest)
        ];
        const damaged = {
          ...storage,
          [approvalKey(admitted.digest)]: latest,
          [reopeningAttemptsKey]:
            fault === "confirmation"
              ? undefined
              : { fence: fence.version, approvals },
          "handover:restore-order": pin,
          [reopeningKey]: fault === "confirmation" ? changed : undefined,
        };
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        for (const [order, parties] of [
          [pin, undefined],
          [other, covered],
        ] as const) {
          expect(yield* site.stage(restorePaused, parties)).toBe(order);
          const before = yield* site.snapshot;
          expect((yield* site.submit(operator, order)).status).toBe(409);
          expect((yield* site.approve(order, parties?.approver)).status).toBe(
            409,
          );
          expect(yield* site.snapshot).toEqual(before);
        }
        // The intact attempt and a genuine later renewal can still complete.
        yield* site.loadSnapshot(storage);
        yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        expect((yield* site.submit(operator, pin)).status).toBe(200);
        expect(execution(yield* site.snapshot, pin)).toEqual(admitted);
      }),
    ),
  30_000,
);

test.each([
  "wrong fence",
  "replaced fence",
  "replaced before attempt",
  "foreign stamp",
  "foreign bytes",
  "malformed pointer",
])(
  "pending Restore inspection and approval reject a contradictory R2 record (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const key = scope + "/approval-fault";
        const closing = fault === "replaced before attempt";
        if (closing)
          yield* site.put(scope + "/fixture-time", {
            phase: "second",
            at: site.candidate.active.receipt.expires,
          });
        else yield* site.put(key, "fail-reopening");
        expect((yield* site.submit(operator, pin)).status).toBe(
          closing ? 403 : 409,
        );
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        yield* site.pinReceipt(restorePaused);
        const storage = { ...(yield* site.snapshot).storage };
        if (closing) expect(storage[reopeningAttemptsKey]).toBeUndefined();
        yield* inspect(site, pin, storage, 200);
        const fence = yield* site.readRelease;
        expect(storage[restoreOrderKey]).toEqual({
          digest: pin,
          fence: fence.version,
        });
        const store = yield* host.bucket;
        if (fault === "wrong fence") {
          storage[reopeningAttemptsKey] = {
            fence: "different-version",
            approvals: [storage["handover:execution:" + pin]],
          };
        } else if (closing || fault === "replaced fence")
          yield* Effect.promise(() => store.put("release", fence.text));
        else if (fault === "malformed pointer")
          yield* Effect.promise(() => store.put("release", "{}"));
        else
          yield* Effect.promise(() =>
            store.put(
              "release",
              fault === "foreign bytes" ? "{}" : site.bytes + "\n",
              {
                customMetadata: { approval: "foreign" },
              },
            ),
          );
        yield* host.restart;
        const before = yield* site.readRelease;
        if (closing) expect(before.version).not.toBe(fence.version);
        yield* inspect(site, pin, storage, 409);
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        expect((yield* site.approve(pin)).status).toBe(409);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(409);
        expect((yield* site.snapshot).storage).toEqual(storage);
        expect(yield* site.readRelease).toEqual(before);
      }),
    ),
  30_000,
);

test.each([
  "rewritten Pause",
  "stamped Restore",
  "stamped Activate",
  "published Activate",
  "rewritten Activate",
  "published Restore",
])(
  "a changed fence prevents the first transition (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const retryPause = fault === "rewritten Pause";
        if (!retryPause) yield* site.run(pause, site.paused);
        const step = retryPause
          ? pause
          : fault.endsWith("Restore")
            ? restorePaused
            : activate;
        const pin = yield* site.stage(step);
        expect((yield* site.approve(pin)).status).toBe(200);
        if (retryPause) {
          yield* site.put(scope + "/fixture-time", {
            phase: "second",
            at: site.candidate.active.receipt.expires,
          });
          expect((yield* site.submit(operator, pin)).status).toBe(403);
        }
        const fence = yield* site.readRelease;
        const store = yield* host.bucket;
        if (fault.startsWith("stamped"))
          yield* Effect.promise(() =>
            store.put("release", fence.text, {
              customMetadata: { approval: "foreign" },
            }),
          );
        else
          yield* site.put(
            scope + "/approval-fault",
            fault.startsWith("rewritten") ? "rewrite-pilot" : "publish-pilot",
          );
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        expect((yield* site.readRelease).version).not.toBe(fence.version);
        yield* host.restart;
        expect((yield* site.snapshot).storage).toEqual(before.storage);
        const reopened = yield* host.bucket;
        yield* Effect.promise(() => reopened.put("release", fence.text));
        expect((yield* site.submit(operator, pin)).status).toBe(200);
      }),
    ),
  30_000,
);

test.each([
  "source version",
  "closing decision",
  "legacy closing decision",
  "legacy digest",
  "missing legacy execution",
])(
  "Restore keeps unresolved evidence after an interrupted close (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const lost = fault === "source version";
        if (lost) yield* site.put(scope + "/approval-fault", "lose-reopening");
        else
          yield* site.put(scope + "/fixture-time", {
            phase: "second",
            at: site.candidate.active.receipt.expires,
          });
        expect((yield* site.submit(operator, pin)).status).toBe(
          lost ? 409 : 403,
        );
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(scope + "/approval-fault"));
        const { storage } = yield* site.snapshot;
        const admitted = yield* decodeRecord(
          storage["handover:execution:" + pin],
        );
        const damaged = { ...storage };
        if (lost)
          damaged[reopeningAttemptsKey] = {
            fence: site.firstVersion,
            approvals: [admitted],
          };
        else {
          expect(storage[reopeningAttemptsKey]).toBeUndefined();
          damaged[approvalKey(admitted.digest)] = {
            ...admitted,
            authority: {
              ...admitted.authority,
              expires: admitted.authority.expires - 1,
            },
          };
          if (
            fault === "legacy closing decision" ||
            fault === "missing legacy execution"
          )
            delete damaged["handover:restore-order"];
          if (fault === "legacy digest") damaged[restoreOrderKey] = pin;
          if (fault === "missing legacy execution")
            delete damaged["handover:execution:" + pin];
        }
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        yield* site.pinReceipt(restorePaused);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        const order = lost ? pin : other;
        if (!lost) yield* site.stage(restorePaused, covered);
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, order)).status).toBe(409);
        expect(
          (yield* site.approve(order, lost ? undefined : backup)).status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        const intact = { ...storage };
        if (fault === "legacy digest") intact[restoreOrderKey] = pin;
        if (fault === "legacy closing decision")
          delete intact["handover:restore-order"];
        yield* site.loadSnapshot(intact);
        expect((yield* site.submit(operator, order)).status).toBe(200);
        expect(execution(yield* site.snapshot, pin)).toEqual(admitted);
      }),
    ),
  30000,
);

test(
  "the ordered attempts must fit the approvals across both Restore orders",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const fence = yield* site.readRelease;
        const fault = scope + "/approval-fault";
        yield* site.put(fault, "fail-reopening");
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        expect((yield* site.submit(operator, other)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(fault));
        const { storage } = yield* site.snapshot;
        const original = yield* decodeRecord(
          storage["handover:execution:" + pin],
        );
        const second = yield* decodeRecord(
          storage["handover:approval:" + other],
        );
        expect(original.approvedAt).toBeLessThan(second.approvedAt);
        const first = {
          ...original,
          authority: { ...original.authority, expires: second.approvedAt },
        };
        const history = {
          ...storage,
          ["handover:execution:" + pin]: first,
          [approvalKey(original.digest)]: first,
        };
        const restore = (approvals: readonly unknown[]) =>
          site.loadSnapshot({
            ...history,
            [reopeningAttemptsKey]: { fence: fence.version, approvals },
          });
        yield* site.pinReceipt(restorePaused);
        yield* restore([second, first]);
        yield* host.restart;
        expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, other)).status).toBe(409);
        expect((yield* site.approve(other, backup)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* restore([first, second]);
        expect((yield* site.submit(operator, other)).status).toBe(200);
      }),
    ),
  30000,
);

test.each(["recurring activation", "orphan refresh", "orphan reconciliation"])(
  "Restore rejects %s before closing or reopening without disturbing either writer",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { live, send } = yield* deliverAfterActivate(site, host);
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: true,
        });
        yield* send(observer, "Observe", live);
        const store = yield* host.bucket;
        yield* site.stageBundle(live.plan.release, site.candidate.html);
        yield* Effect.promise(() =>
          store.put("verified/" + live.plan.evidence, site.candidate.bytes),
        );
        const first = yield* site.stage(restore, parties, live);
        expect((yield* site.approve(first)).status).toBe(200);
        const open = (yield* site.snapshot).storage;
        const patch: Record<string, unknown> = {};
        if (fault === "recurring activation") {
          for (const prefix of ["admit:", "Approve:", "Start:"]) {
            const key = prefix + live.operation;
            const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(
              open[key],
            );
            patch[key] = {
              ...entry,
              authority: { ...entry.authority, policyVersion: "intervening" },
            };
          }
        } else
          patch[
            fault === "orphan refresh"
              ? "refresh:missing"
              : "recovery:reconcile:missing"
          ] = {};
        const reject = Effect.fnUntraced(function* (intact: typeof open) {
          yield* site.loadSnapshot({ ...intact, ...patch });
          yield* host.restart;
          const before = yield* site.snapshot;
          expect((yield* site.submit(operator, first)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
          yield* site.loadSnapshot(intact);
        });
        yield* reject(open);
        const key = scope + "/approval-fault";
        yield* site.put(key, "fail-reopening");
        expect((yield* site.submit(operator, first)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        const closed = (yield* site.snapshot).storage;
        expect(closed["handover:execution:" + first]).toBeDefined();
        yield* reject(closed);
        expect((yield* site.submit(operator, first)).status).toBe(200);
      }),
    ),
  60000,
);

test.each(["JWT", "grant", "policy", "health", "backup", "recurrence"])(
  "the Restore closing %s must cover the final observation before a backup can reopen",
  (boundary) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { live, send } = yield* deliverAfterActivate(site, host);
        const observedAt = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          observedAt,
          healthy: true,
        });
        yield* send(observer, "Observe", live);
        const store = yield* host.bucket;
        yield* site.stageBundle(live.plan.release, site.candidate.html);
        yield* Effect.promise(() =>
          store.put("verified/" + live.plan.evidence, site.candidate.bytes),
        );
        const first = yield* site.stage(restore, parties, live);
        expect((yield* site.approve(first)).status).toBe(200);
        const key = "Observe:" + live.operation;
        const open = (yield* site.snapshot).storage;
        const report = yield* Schema.decodeUnknownEffect(JournalEntry)(
          open[key],
        );
        const unhealthy = {
          ...report,
          input: {
            ...report.input,
            action: { ...report.input.action, healthy: false },
          },
          receipt: { ...report.receipt, result: "failed" },
        };
        if (boundary === "health") {
          yield* site.loadSnapshot({ ...open, [key]: unhealthy });
          yield* host.restart;
          const before = yield* site.snapshot;
          expect((yield* site.submit(operator, first)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
          yield* site.loadSnapshot(open);
        }
        const fault = scope + "/approval-fault";
        yield* site.put(fault, "fail-reopening");
        expect((yield* site.submit(operator, first)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(fault));
        if (boundary === "backup" || boundary === "recurrence")
          yield* site.configure(site.staffed);
        if (boundary === "grant")
          yield* site.configure({
            ...site.staffed,
            expiries: site.staffed.expiries.map((row) =>
              row.principal === parties.approver
                ? { ...row, expires: observedAt }
                : row,
            ),
          });
        const other = yield* site.stage(restore, covered, live);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        const saved = yield* decodeRecord(
          storage["handover:execution:" + first],
        );
        const current = yield* decodeRecord(
          storage["handover:approval:" + other],
        );
        const expired = {
          ...saved,
          approvedAt: boundary === "policy" ? saved.approvedAt : observedAt - 1,
          authority:
            boundary === "policy"
              ? { ...saved.authority, policyVersion: "changed" }
              : boundary === "grant"
                ? {
                    ...saved.authority,
                    policyVersion: current.authority.policyVersion,
                  }
                : { ...saved.authority, expires: observedAt },
        };
        const intact = { ...storage };
        delete intact[reopeningAttemptsKey];
        const patch =
          boundary === "recurrence"
            ? {
                [key]: {
                  ...report,
                  authority: {
                    ...report.authority,
                    policyVersion: "intervening",
                  },
                },
              }
            : boundary === "backup"
              ? {
                  [approvalKey(current.digest)]: {
                    ...current,
                    approvedAt: observedAt - 1,
                  },
                }
              : boundary === "health"
                ? { [key]: unhealthy }
                : {
                    ["handover:execution:" + first]: expired,
                    [approvalKey(saved.digest)]: expired,
                  };
        yield* site.loadSnapshot({ ...intact, ...patch });
        yield* site.pinReceipt(restore, live);
        yield* host.restart;
        expect((yield* site.readReceipt(operator, first)).status).toBe(
          boundary === "backup" ? 200 : 409,
        );
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, other)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        if (boundary !== "backup")
          expect((yield* site.approve(other, backup)).status).toBe(409);
        yield* site.loadSnapshot(intact);
        expect((yield* site.submit(operator, other)).status).toBe(200);
      }),
    ),
  30000,
);

test(
  "a missing superseded Import approval cannot be replaced after restart",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const first = yield* site.importPilot;
        yield* activateSite(site, host);
        expect(yield* site.stage(site.importOrder)).toBe(first);
        const { storage } = yield* site.snapshot;
        const saved = yield* decodeRecord(
          storage["handover:execution:" + first],
        );
        const { [approvalKey(saved.digest)]: lost, ...damaged } = storage;
        expect(lost).toEqual(saved);
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        const before = yield* site.snapshot;
        expect((yield* site.approve(first)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* site.loadSnapshot(storage);
        expect((yield* site.approve(first)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "an unused mismatched approval can be replaced without admitting the wrong order",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        const key = "handover:approval:" + pin;
        const original = yield* decodeRecord(storage[key]);
        const alternate = yield* decodeRecord(
          storage["handover:approval:" + other],
        );
        yield* site.stage(restorePaused);
        for (const damaged of [
          alternate,
          { ...alternate, digest: original.digest },
        ]) {
          yield* site.loadSnapshot({ ...storage, [key]: damaged });
          yield* host.restart;
          expect((yield* site.submit(operator, pin)).status).toBe(403);
          expect((yield* site.approve(pin)).status).toBe(200);
          const replacement = yield* decodeRecord(
            (yield* site.snapshot).storage[key],
          );
          expect(replacement.order).toEqual(original.order);
          expect(replacement.digest).toBe(original.digest);
        }
        expect((yield* site.submit(operator, pin)).status).toBe(200);
      }),
    ),
  30000,
);

test.each([
  ["Start", runner, restoreOrderKey],
  ["Deliver", runner, restoreOrderKey],
  ["Deliver", runner, reopeningAttemptsKey],
  ["Deliver", runner, reopeningKey],
  ["Start", runner, "recurring activation"],
  ["Rollback", operator, "recurring activation"],
  ["Deliver", runner, "recurring activation"],
  ["Observe", observer, "recurring activation"],
  ["Observe", observer, "damaged slot"],
  ["Rollback", operator, "superseded Import"],
] as const)(
  "%s by %s checks the whole signed handover and journal (%s)",
  (action, actor, fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const legacy = fault === "superseded Import";
        const earlier = legacy ? yield* site.importPilot : undefined;
        if (legacy) yield* site.configure(site.staffed);
        const { send, live } = yield* activateSite(site, host);
        const { post, target } = site.candidate;
        const prior = {
          ...target,
          operation: Target.fields.operation.make("cancelled"),
        };
        yield* send(operator, "Request", prior);
        yield* send(operator, "Cancel", prior);
        if (action !== "Rollback") {
          yield* send(operator, "Request");
          yield* send(reviewer, "Approve");
        }
        if (action === "Deliver" || action === "Observe")
          yield* send(runner, "Start");
        if (action === "Observe") {
          yield* send(runner, "Deliver");
          yield* site.put(scope + "/observation", {
            target: live,
            observer,
            healthy: true,
            observedAt: yield* Clock.currentTimeMillis,
          });
        }
        const saved = yield* site.snapshot;
        const storage = { ...saved.storage };
        const version = earlier
          ? (yield* decodeRecord(execution(saved, earlier))).authority
              .policyVersion
          : "intervening";
        if (earlier) {
          // A legacy writer recorded both Imports but neither gate approval.
          // A, B, A, C is possible only if the first Import is ignored.
          yield* site.configure(site.staffed);
          for (const [key, value] of Object.entries(storage)) {
            if (!key.startsWith("handover:execution:")) continue;
            const record = yield* decodeRecord(value);
            if (record.order.instruction._tag === "Import") continue;
            delete storage[key];
            delete storage[approvalKey(record.digest)];
          }
        }
        const rows = { ...storage };
        if (
          fault === restoreOrderKey ||
          fault === reopeningAttemptsKey ||
          fault === reopeningKey
        ) {
          rows[fault] = "d".repeat(64);
        } else if (fault === "damaged slot") {
          const state = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
            rows["state"],
          );
          rows["state"] = { ...state, live: "d".repeat(64) };
        } else {
          // A policy version cannot recur after an intervening replacement.
          for (const prefix of ["admit:", "Cancel:"]) {
            const key = prefix + prior.operation;
            const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(
              rows[key],
            );
            rows[key] = {
              ...entry,
              authority: { ...entry.authority, policyVersion: version },
            };
          }
        }
        yield* site.loadSnapshot(rows);
        yield* host.restart;
        const before = yield* site.snapshot;
        const { plan } = site.earlier;
        const rollback = { ...target, plan: { ...plan, id: plan.evidence } };
        const proposal = action === "Rollback" ? rollback : target;
        const command = post(
          actor,
          { action, target: action === "Observe" ? live : proposal },
          scope,
          "3",
        );
        expect((yield* command).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* site.loadSnapshot(storage);
        const accepted = yield* command;
        expect(accepted.status).toBe(200);
        expect(
          yield* Effect.promise<unknown>(() => accepted.json()),
        ).toMatchObject({ operation: target.operation });
      }),
    ),
  30000,
);

test.each(["refresh", "health"])(
  "%s checks reconciliation against the first observation even after a refresh",
  (path) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { send, live } = yield* deliverAfterActivate(site, host);
        const { post } = site.candidate;
        const first = yield* Clock.currentTimeMillis;
        const observe = (observedAt: number) =>
          site.put(scope + "/observation", {
            observer,
            target: live,
            observedAt,
            healthy: true,
          });
        yield* observe(first);
        yield* send(observer, "Observe", live);
        yield* site.configure({
          ...site.staffed,
          policy: {
            ...site.staffed.policy,
            changeScope: { organizationId: "example", projectId: "app" },
          },
        });
        const refresh = Effect.fnUntraced(function* (observedAt: number) {
          yield* observe(observedAt);
          yield* site.time(observedAt);
          return (yield* post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status;
        });
        const now = first + 31_000;
        expect(yield* refresh(now)).toBe(200);
        const { storage } = yield* site.snapshot;
        const report = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage["Observe:" + live.operation],
        );
        const { authority } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ authority: Authority }),
        )(storage[refreshKey(live)]);
        const admission = {
          target: live,
          operator,
          authority: report.authority,
          acknowledgedAt: first + 30_000,
        };
        const key = "Observe:" + live.operation;
        for (const [valid, receipt, original] of [
          [false, { ...admission, acknowledgedAt: first + 30_001 }, report],
          // The current policy cannot precede a prior one and reappear.
          [false, { ...admission, authority }, report],
          // A verifier has no Admin grant to reconcile a switch.
          [
            false,
            { ...admission, operator: reviewer, authority },
            { ...report, authority },
          ],
          [true, { ...admission, authority }, { ...report, authority }],
          [true, admission, report],
        ] as const) {
          yield* site.loadSnapshot({
            ...storage,
            [key]: original,
            [reconcileKey(live)]: receipt,
          });
          const before = (yield* site.snapshot).storage;
          if (path === "refresh") {
            expect(yield* refresh(now + 1)).toBe(valid ? 200 : 409);
            if (!valid) expect((yield* site.snapshot).storage).toEqual(before);
          } else {
            yield* site.time(now);
            const response = yield* post(
              operator,
              {},
              scope,
              "3",
              "/_environment",
            );
            expect(response.status).toBe(200);
            const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
              yield* Effect.promise<unknown>(() => response.json()),
            );
            expect(view.health).toBe(valid ? "healthy" : "unknown");
            expect(view.observedAt).toBe(
              valid
                ? EnvironmentView.fields.observedAt.schema.make(now)
                : undefined,
            );
          }
        }
      }),
    ),
  30000,
);

test.each([true, false])(
  "a competing Restore keeps the fence if only one winner fits (larger first %s)",
  (largerFirst) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const first = yield* site.stage(
          restorePaused,
          largerFirst ? covered : parties,
        );
        expect(
          (yield* site.approve(first, largerFirst ? backup : reviewer)).status,
        ).toBe(200);
        const next = yield* site.stage(
          restorePaused,
          largerFirst ? parties : covered,
        );
        expect(
          (yield* site.approve(next, largerFirst ? reviewer : backup)).status,
        ).toBe(200);
        const { storage } = yield* site.snapshot;
        const admitted = yield* decodeRecord(
          storage["handover:approval:" + first],
        );
        const approval = yield* decodeRecord(
          storage["handover:approval:" + next],
        );
        const store = yield* host.bucket;
        const fence = yield* site.readRelease;
        const item = yield* Effect.promise(() => store.head("release"));
        if (!item) return yield* Effect.die("Missing fence");
        const attempts = { fence: fence.version, approvals: [admitted] };
        // Model a value limit in UTF-8 bytes. The two valid winner names
        // differ in length, so only one confirmation fits.
        const encode = Schema.encodeOption(
          Schema.fromJsonString(Schema.Unknown),
        );
        const size = (value: unknown) =>
          new TextEncoder().encode(Option.getOrThrow(encode(value))).byteLength;
        const history = { ...attempts, approvals: [admitted, approval] };
        const smaller = largerFirst ? approval : admitted;
        const larger = largerFirst ? admitted : approval;
        const limit = size({ winner: smaller, history });
        expect(size(history)).toBeLessThan(limit);
        expect(size({ winner: larger, history })).toBeGreaterThan(limit);
        const separateWinners: boolean[] = [];
        let rows = new Map<string, unknown>([
          [reopeningAttemptsKey, attempts],
          [
            "handover:restore-order",
            { digest: admitted.digest, fence: fence.version },
          ],
          ["migration:source", storage["migration:source"]],
        ]);
        const result = yield* reopenPilot(
          {
            kv: {
              get: (key) => rows.get(key),
              put: (key, value) => {
                // A shared reference would be encoded as a back-reference,
                // understating capacity for the separately read winner.
                if (
                  key === reopeningKey &&
                  Schema.is(Confirmation)(value) &&
                  "winner" in value
                )
                  separateWinners.push(
                    !value.history.approvals.includes(value.winner),
                  );
                if (size(value) > limit)
                  throw new RangeError("value too large");
                rows.set(key, value);
              },
              delete: (key) => rows.delete(key),
            },
            transactionSync: (run) => {
              const prior = new Map(rows);
              try {
                return run();
              } catch (error) {
                rows = prior;
                throw error;
              }
            },
          },
          store,
          { ...fence, etag: item.etag, stamp: undefined },
          site.first,
          { approval, validNow: () => true },
        ).pipe(Effect.flip);
        expect(yield* site.readRelease).toEqual(fence);
        expect(rows.get(reopeningAttemptsKey)).toEqual(attempts);
        expect(rows.has(reopeningKey)).toBe(false);
        expect(separateWinners).toEqual(largerFirst ? [true] : [true, true]);
        expect(result).toMatchObject({ status: 409 });
      }),
    ),
  30_000,
);

test(
  "Pause and Activate retries require a consistent transition chain",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* activateSite(site, host);
        const { storage } = yield* site.snapshot;
        yield* site.loadSnapshot({
          ...storage,
          "handover:receipt:2": {
            instruction: activate,
            fence: { scope, epoch: 3, phase: "restored", pointer: site.state },
          },
        });
        yield* host.restart;
        for (const step of [activate, pause]) {
          const pin = yield* site.stage(step, parties, site.applied);
          const before = yield* site.snapshot;
          expect((yield* site.submit(operator, pin)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot(storage);
        for (const step of [activate, pause]) {
          const pin = yield* site.stage(step, parties, site.applied);
          expect((yield* site.submit(operator, pin)).status).toBe(200);
        }
        const other = yield* site.stage(activate, covered, site.applied);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        const approved = yield* site.snapshot;
        yield* site.put(scope + "/approval-fault", "publish-pilot");
        expect((yield* site.submit(operator, other)).status).toBe(409);
        expect((yield* site.snapshot).storage).toEqual(approved.storage);
      }),
    ),
  30_000,
);

test(
  "confirmed Restore refuses a damaged closing record before renewing or replaying",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        yield* site.pinReceipt(restorePaused);
        const { storage } = yield* site.snapshot;
        for (const close of [
          { digest: pin },
          { digest: pin, fence: site.firstVersion },
          { digest: pin, fence: (yield* site.readRelease).version },
        ]) {
          yield* inspect(
            site,
            pin,
            { ...storage, [restoreOrderKey]: close },
            409,
          );
          const before = yield* site.snapshot;
          expect((yield* site.approve(pin)).status).toBe(409);
          expect((yield* site.submit(operator, pin)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* inspect(site, pin, storage, 200);
      }),
    ),
  30_000,
);
