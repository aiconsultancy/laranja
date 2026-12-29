import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import {
  backup,
  parties,
  deliverAfterActivate,
  restore,
  covered,
  decodeRecord,
  drill,
  execution,
  pause,
  restorePaused,
} from "./approval-site-fixture.ts";
import {
  approvalKey,
  reopeningAttemptsKey,
  reopeningKey,
} from "./handover-approval.ts";
import { JournalEntry } from "./journal.ts";
import { human as operator, scope, observer } from "./signed-fixture.ts";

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
  "source version",
  "closing decision",
  "legacy closing decision",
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
