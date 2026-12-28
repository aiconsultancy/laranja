import { expect, test } from "bun:test";

import { Effect } from "effect";

import {
  activate,
  backup,
  covered,
  decodeRecord,
  drill,
  execution,
  pause,
  requester,
  restore,
  restorePaused,
  type Site,
} from "./approval-site-fixture.ts";
import { committedApproval } from "./handover-approval.ts";
import { transitionReceipt } from "./handover.ts";
import { reopeningRecord } from "./reopening.ts";
import {
  agent,
  human as operator,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const inspect = Effect.fnUntraced(function* (
  site: Site,
  instruction: typeof pause,
  pin: string,
  reopening?: object,
) {
  yield* site.pinReceipt(instruction);
  const before = yield* site.snapshot;
  const { approvedAt } = yield* decodeRecord(execution(before, pin));
  const result = yield* site.readReceipt(operator, pin);
  expect(result.status).toBe(200);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  expect(yield* Effect.promise<unknown>(() => result.json())).toEqual({
    order: pin,
    approvedAt,
    receipt: before.storage["handover:receipt:" + instruction.epoch],
    ...(reopening ? { reopening } : {}),
  });
  expect(yield* site.snapshot).toEqual(before);
});

test(
  "only the nominated current Admin can read the pinned SQLite receipt, even with no executable order",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { readReceipt, snapshot, configure, staffed } = site;
        const imported = yield* site.importPilot;
        const pin = yield* site.run(pause, site.paused);
        expect((yield* readReceipt(operator, pin)).status).toBe(403);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        const restored = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: site.first,
        });
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(scope + "/handover"));
        yield* host.restart;
        yield* configure(staffed);
        yield* inspect(site, pause, pin);
        yield* inspect(site, activate, active);
        const { approvedAt } = yield* decodeRecord(
          execution(yield* snapshot, restored),
        );
        yield* inspect(site, restore, restored, {
          _tag: "Confirmed",
          stamp: restored + ":" + approvedAt,
        });
        const before = yield* snapshot;
        expect((yield* site.submit(operator, restored)).status).toBe(403);
        for (const who of [
          requester,
          backup,
          reviewer,
          observer,
          agent,
          runner,
        ]) {
          const denied = yield* readReceipt(who, restored);
          expect(denied.status).toBe(403);
          expect(yield* Effect.promise(() => denied.text())).toBe("");
        }
        expect((yield* readReceipt(operator, pin)).status).toBe(409);
        expect((yield* readReceipt(operator, restored, "{}")).status).toBe(400);
        expect(yield* snapshot).toEqual(before);
        yield* configure({
          ...staffed,
          policy: {
            ...staffed.policy,
            grants: staffed.policy.grants.map((grant) => ({
              ...grant,
              production: "Viewer",
            })),
          },
        });
        expect((yield* readReceipt(operator, restored)).status).toBe(403);
        yield* configure({ ...staffed, revoked: [operator] });
        expect((yield* readReceipt(operator, restored)).status).toBe(403);
        yield* configure({
          ...staffed,
          policy: {
            ...staffed.policy,
            changeScope: { organizationId: "example", projectId: "other" },
          },
        });
        expect((yield* readReceipt(operator, restored)).status).toBe(403);
        yield* configure(staffed);
        yield* site.pinReceipt(site.importOrder);
        expect((yield* readReceipt(operator, imported)).status).toBe(409);
        const other = yield* site.stage(restore, covered);
        yield* site.pinReceipt(restore, site.earlier, covered);
        expect((yield* readReceipt(operator, other)).status).toBe(409);
      }),
    ),
  30_000,
);

test(
  "a contradictory gate, malformed attempt or unrelated confirmation cannot prove Restore",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const paused = yield* site.snapshot;
        const pin = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        const after = yield* site.snapshot;
        const approval = yield* decodeRecord(execution(after, pin));
        const { order } = approval;
        const { instruction } = order;
        if (instruction._tag !== "Restore")
          return yield* Effect.die("Missing Restore");
        const values = new Map(Object.entries(after.storage));
        expect(transitionReceipt(values, instruction)).toBeDefined();
        values.set("handover:fence", paused.storage["handover:fence"]);
        expect(transitionReceipt(values, instruction)).toBeUndefined();
        const records = new Map<string, unknown>();
        const refused = Effect.gen(function* () {
          const error = yield* Effect.flip(reopeningRecord(records, approval));
          expect(error.status).toBe(409);
        });
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [{}],
        });
        yield* refused;
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [approval],
        });
        records.set("handover:reopening", approval);
        yield* refused;
        records.delete("handover:reopening-attempts");
        records.set("handover:reopening", {
          ...approval,
          order: { ...order, target: site.applied },
        });
        yield* refused;
        // The same digest cannot represent two nominations, even in attempts
        // attributed to a different order than the one that closed SQLite.
        records.set("handover:reopening", {
          ...approval,
          order: { ...order, operator: requester },
        });
        yield* refused;
        records.delete("handover:reopening");
        const changed = { ...approval, order: { ...order, approval: covered } };
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [changed],
        });
        yield* refused;
        const other = yield* site.stage(restorePaused, covered);
        const first = { ...changed, digest: other };
        const second = {
          ...first,
          approvedAt: first.approvedAt + 1,
          order: {
            ...first.order,
            approval: { ...covered, requester: operator },
          },
        };
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [first, second],
        });
        yield* refused;
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [first, { ...first, approvedAt: first.approvedAt + 1 }],
        });
        expect((yield* reopeningRecord(records, approval))._tag).toBe(
          "Unconfirmed",
        );
      }),
    ),
  30_000,
);

test(
  "Restore stamps cannot borrow another execution or outlive the approving authority",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const paused = yield* site.run(pause, site.paused);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        const pin = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: site.first,
        });
        const snapshot = yield* site.snapshot;
        const committed = yield* decodeRecord(execution(snapshot, pin));
        const key = "handover:execution:" + pin;
        const records = new Map(Object.entries(snapshot.storage));
        const confirm = "handover:reopening";
        const attempts = "handover:reopening-attempts";
        const refused = Effect.gen(function* () {
          const error = yield* Effect.flip(reopeningRecord(records, committed));
          expect(error.status).toBe(409);
        });
        for (const digest of [paused, active]) {
          const borrowed = { ...committed, digest };
          records.set(confirm, borrowed);
          yield* refused;
          records.delete(confirm);
          records.set(attempts, { fence: "v", approvals: [borrowed] });
          yield* refused;
          records.delete(attempts);
        }
        const backupPin = yield* site.stage(restore, covered);
        const winning = {
          ...committed,
          digest: backupPin,
          order: { ...committed.order, approval: covered },
        };
        records.set(confirm, winning);
        const otherKey = "handover:execution:" + backupPin;
        for (const saved of [{}, committed, winning]) {
          records.set(otherKey, saved);
          yield* refused;
        }
        records.delete(otherKey);
        for (const offset of [0, 1]) {
          const invalid = {
            ...committed,
            approvedAt: committed.authority.expires + offset,
          };
          records.set(key, invalid);
          expect(committedApproval(records, committed)).toBeUndefined();
          records.set(key, committed);
          records.set(confirm, invalid);
          yield* refused;
          records.delete(confirm);
          records.set(attempts, { fence: "v", approvals: [invalid] });
          yield* refused;
          records.delete(attempts);
        }
        const historical = yield* decodeRecord({
          ...committed,
          approvedAt: 1,
          authority: { ...committed.authority, expires: 2 },
        });
        records.set(key, historical);
        expect(committedApproval(records, committed)).toEqual(historical);
        records.set(confirm, historical);
        expect((yield* reopeningRecord(records, historical))._tag).toBe(
          "Confirmed",
        );
        records.delete(confirm);
        records.set(key, committed);
        records.set(attempts, { fence: "v", approvals: [winning, winning] });
        yield* refused;
      }),
    ),
  30_000,
);

test.each([
  ["replace-receipt-order", 409],
  ["replace-receipt-rules", 403],
] as const)(
  "a change during inspection prevents the read from returning a receipt: %s",
  (fault, status) =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const pin = yield* site.run(pause, site.paused);
        yield* site.pinReceipt(pause);
        yield* site.put(scope + "/approval-fault", fault);
        const before = yield* site.snapshot;
        const response = yield* site.readReceipt(operator, pin);
        expect(response.status).toBe(status);
        expect(yield* Effect.promise(() => response.text())).toBe("");
        const after = yield* site.snapshot;
        expect(after.storage).toEqual(before.storage);
        expect(after.provider).toEqual(before.provider);
        expect(after.store).toEqual(before.store);
      }),
    ),
  30_000,
);
