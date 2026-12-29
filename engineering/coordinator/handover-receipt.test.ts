import { expect, test } from "bun:test";

import { Clock, Effect } from "effect";

import {
  activate,
  activateSite,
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
import { committedApprovals, validDecision } from "./handover-approval.ts";
import { transitionReceipts, type InspectionStore } from "./handover.ts";
import { sha256 } from "./proof.ts";
import { reopeningRecord } from "./reopening.ts";
import {
  access,
  agent,
  human as operator,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const stored = (values: Map<string, unknown>): InspectionStore => ({
  get: (key) => values.get(key),
  list: ({ prefix, limit }) =>
    Array.from(values)
      .filter(([key]) => key.startsWith(prefix))
      .slice(0, limit),
});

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
        yield* inspect(site, pause, pin);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        yield* inspect(site, activate, active);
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
  "the signed inspection copy must have been eligible for approval even when its digest agrees",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const pin = yield* site.run(pause, site.paused);
        yield* site.pinReceipt(pause);
        const before = yield* site.snapshot;
        const saved = yield* decodeRecord(execution(before, pin));
        const key = scope + "/handover-receipt";
        const control = yield* host.control;
        const item = yield* Effect.promise(() => control.get(key));
        if (!item) return yield* Effect.die("Missing inspection order");
        const text = yield* Effect.promise(() => item.text());
        // The signed reader must reject a BOM even under the original
        // digest. Hashing a decoder's stripped string would accept it.
        const prefixed = "\uFEFF" + text;
        yield* Effect.promise(() => control.put(key, prefixed));
        const untouched = yield* site.snapshot;
        const denied = yield* site.readReceipt(operator, pin);
        expect(denied.status).toBe(409);
        expect(yield* Effect.promise(() => denied.text())).toBe("");
        expect(yield* site.snapshot).toEqual(untouched);
        for (const raw of [
          prefixed,
          text + "\n",
          '{"operator":"user:other",' + text.slice(1),
        ]) {
          const digest = yield* sha256(raw);
          const changed = { ...saved, digest };
          yield* Effect.promise(() => control.put(key, raw));
          yield* site.loadSnapshot({
            ...before.storage,
            ["handover:approval:" + pin]: undefined,
            ["handover:execution:" + pin]: undefined,
            ["handover:approval:" + digest]: changed,
            ["handover:execution:" + digest]: changed,
          });
          const initial = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, digest);
          expect(response.status).toBe(409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* site.snapshot).toEqual(initial);
        }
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
        expect(
          transitionReceipts(stored(values), instruction.scope),
        ).toBeDefined();
        values.set("handover:fence", paused.storage["handover:fence"]);
        expect(
          transitionReceipts(stored(values), instruction.scope),
        ).toBeUndefined();
        const records = new Map<string, unknown>();
        const now = approval.approvedAt + 1;
        const refused = Effect.gen(function* () {
          const error = yield* Effect.flip(
            reopeningRecord(records, approval, site.firstVersion, now),
          );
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
        records.set("handover:approval:" + other, {
          ...first,
          approvedAt: first.approvedAt + 1,
        });
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [first, second],
        });
        yield* refused;
        records.set("handover:reopening-attempts", {
          fence: "v",
          approvals: [first, { ...first, approvedAt: first.approvedAt + 1 }],
        });
        expect(
          (yield* reopeningRecord(records, approval, site.firstVersion, now))
            .record?._tag,
        ).toBe("Superseded");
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
        const now = yield* Clock.currentTimeMillis;
        const read = () =>
          committedApprovals(stored(records), committed, now)?.execution;
        const confirm = "handover:reopening";
        const attempts = "handover:reopening-attempts";
        const refused = Effect.gen(function* () {
          const error = yield* Effect.flip(
            reopeningRecord(records, committed, site.firstVersion, now),
          );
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
        records.set("handover:approval:" + backupPin, winning);
        records.set(confirm, winning);
        const otherKey = "handover:execution:" + backupPin;
        for (const saved of [{}, committed, winning]) {
          records.set(otherKey, saved);
          yield* refused;
        }
        records.delete(otherKey);
        records.delete(confirm);
        // No R2 stamp is needed for two SQLite executions to conflict.
        expect(read()).toEqual(committed);
        records.set(otherKey, winning);
        expect(read()).toBeUndefined();
        records.delete(otherKey);
        const { order, authority } = committed;
        const { approval } = order;
        for (const invalid of [
          { ...committed, approvedAt: authority.expires },
          { ...committed, approvedAt: authority.expires + 1 },
          { ...committed, approvedAt: now + 1 },
          {
            ...committed,
            authority: {
              ...authority,
              delegation: site.staffed.delegations[0],
            },
          },
          { ...committed, order: { ...order, operator: agent } },
          {
            ...committed,
            order: { ...order, approval: { ...approval, requester: agent } },
          },
          ...[agent, operator, requester].map((approver) => ({
            ...committed,
            order: { ...order, approval: { ...approval, approver } },
          })),
        ]) {
          expect(validDecision(yield* decodeRecord(invalid), now)).toBe(false);
          records.set(key, invalid);
          expect(read()).toBeUndefined();
          records.set(key, committed);
          records.set(confirm, invalid);
          yield* refused;
          records.delete(confirm);
          records.set(attempts, { fence: "v", approvals: [invalid] });
          yield* refused;
          records.delete(attempts);
        }
        for (const invalid of [
          {
            ...committed,
            authority: { ...authority, expires: authority.expires + 1 },
          },
          { ...committed, authority: { ...authority, policyVersion: "other" } },
          { ...winning, order: { ...winning.order, target: site.applied } },
          {
            ...winning,
            order: { ...winning.order, instruction: restorePaused },
          },
        ]) {
          records.set(confirm, invalid);
          yield* refused;
          records.delete(confirm);
          records.set(attempts, { fence: "v", approvals: [invalid] });
          yield* refused;
          records.delete(attempts);
        }
        records.set(confirm, committed);
        expect(
          (yield* Effect.flip(
            reopeningRecord(records, undefined, site.firstVersion, now),
          )).status,
        ).toBe(409);
        records.delete(confirm);
        records.set(attempts, { fence: "v", approvals: [committed] });
        expect(
          (yield* Effect.flip(
            reopeningRecord(records, undefined, site.firstVersion, now),
          )).status,
        ).toBe(409);
        records.delete(attempts);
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
        const imported = yield* site.importPilot;
        const pin = yield* site.run(pause, site.paused);
        if (fault === "replace-receipt-rules")
          yield* site.loadSnapshot({
            ...(yield* site.snapshot).storage,
            ["handover:execution:" + imported]: undefined,
          });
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

test(
  "signed inspection reconciles staged Import, all SQLite keys and retained renewals before returning evidence",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        const paused = yield* site.run(pause, site.paused);
        const pin = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        yield* site.pinReceipt(restorePaused);
        const before = yield* site.snapshot;
        const staged = yield* decodeRecord(execution(before, imported));
        const committed = yield* decodeRecord(execution(before, pin));
        const importKey = "handover:execution:" + imported;
        const latestKey = "handover:approval:" + pin;
        const confirm = "handover:reopening";
        const source = {
          instruction: site.importOrder,
          target: site.earlier,
          etag: site.firstEtag,
          version: site.firstVersion,
        };
        expect(before.storage["migration:source"]).toEqual(source);
        // Every read goes through the real signed route. The disposable fixture
        // loads a copy of the snapshot before that read, outside the handler.
        const read = Effect.fnUntraced(function* (
          changes: Record<string, unknown>,
          status: number,
        ) {
          yield* site.loadSnapshot({ ...before.storage, ...changes });
          const initial = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, pin);
          expect(response.status).toBe(status);
          expect(response.headers.get("Cache-Control")).toBe("no-store");
          expect(yield* site.snapshot).toEqual(initial);
          return response;
        });
        const refused = Effect.fnUntraced(function* (
          changes: Record<string, unknown>,
        ) {
          const response = yield* read(changes, 409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
        });
        const partial = yield* read(
          {
            [importKey]: undefined,
            ["handover:approval:" + imported]: undefined,
          },
          409,
        );
        expect(yield* Effect.promise<unknown>(() => partial.json())).toEqual({
          importExecution: "unverified",
          order: pin,
          approvedAt: committed.approvedAt,
          receipt: before.storage["handover:receipt:2"],
          reopening: {
            _tag: "Confirmed",
            stamp: pin + ":" + committed.approvedAt,
          },
        });
        const legacyAttempts = yield* read(
          {
            [importKey]: undefined,
            [confirm]: undefined,
            "handover:reopening-attempts": {
              fence: "v",
              approvals: [committed],
            },
          },
          409,
        );
        expect(
          yield* Effect.promise<unknown>(() => legacyAttempts.json()),
        ).toMatchObject({
          importExecution: "unverified",
          reopening: {
            _tag: "Unconfirmed",
            fence: "v",
            stamps: [pin + ":" + committed.approvedAt],
          },
        });
        for (const history of [{}, { [importKey]: undefined }]) {
          yield* refused({
            ...history,
            [confirm]: undefined,
            "handover:reopening-attempts": {
              fence: source.version,
              approvals: [committed],
            },
          });
        }
        // A previous proof with no previous release would never have
        // passed verifyPilot, even if all these saved copies agree.
        const orphan = {
          ...site.first,
          previousEvidence: site.applied.plan.evidence,
        };
        const instruction = {
          ...site.importOrder,
          original: orphan,
          expected: orphan,
        };
        const fence = (epoch: number, phase: string) => ({
          scope,
          epoch,
          phase,
          pointer: orphan,
        });
        const invalidImport = {
          ...staged,
          order: { ...staged.order, instruction },
        };
        for (const decision of [invalidImport, undefined]) {
          yield* refused({
            original: orphan,
            "migration:source": { ...source, instruction },
            [importKey]: decision,
            ["handover:approval:" + imported]: decision,
            "handover:receipt:import": {
              instruction,
              fence: fence(1, "imported"),
            },
            "handover:receipt:1": {
              instruction: pause,
              fence: fence(2, "paused"),
            },
            "handover:receipt:2": {
              instruction: restorePaused,
              fence: fence(3, "restored"),
            },
            "handover:fence": fence(3, "restored"),
          });
        }
        const displaced = "b".repeat(64);
        yield* refused({
          ["handover:execution:" + displaced]: {
            ...invalidImport,
            digest: displaced,
          },
        });
        const earlier = (generation: number, release: string) => {
          const pointer = { ...site.first, generation, current: release };
          const target = {
            ...site.earlier,
            generation,
            plan: { ...site.earlier.plan, release },
          };
          const instruction = {
            ...site.importOrder,
            original: pointer,
            expected: pointer,
          };
          return {
            ["handover:execution:" + displaced]: {
              ...staged,
              digest: displaced,
              order: { ...staged.order, target, instruction },
            },
          };
        };
        // Reusing a pilot operation label alone is legitimate. A single
        // evidence ID cannot name two releases across earlier stagings.
        yield* read(
          earlier(site.first.generation - 1, site.earlier.plan.release),
          200,
        );
        yield* refused(
          earlier(site.first.generation - 1, site.applied.plan.release),
        );
        yield* refused({
          ["handover:execution:" + displaced]: {
            ...staged,
            digest: displaced,
            order: {
              ...staged.order,
              target: { ...site.earlier, operation: "another" },
            },
          },
        });
        const noAttempt = yield* read({ [confirm]: undefined }, 200);
        expect(
          yield* Effect.promise<unknown>(() => noAttempt.json()),
        ).toMatchObject({
          reopening: { _tag: "NoRecord" },
        });
        const other = { ...site.earlier, operation: "other" };
        const previous = { ...site.first, previous: site.applied.plan.release };
        const changed = {
          ...site.importOrder,
          original: previous,
          expected: previous,
        };
        yield* refused({
          ["handover:execution:" + displaced]: {
            ...staged,
            digest: displaced,
            order: { ...staged.order, instruction: changed },
          },
        });
        const renewed = { ...committed, approvedAt: committed.approvedAt + 1 };
        const contradictory = {
          ...renewed,
          authority: { ...renewed.authority, policyVersion: "other" },
        };
        yield* read({ [latestKey]: renewed, [confirm]: renewed }, 200);
        const unused = { ...committed, digest: "a".repeat(64) };
        for (const changes of [
          { [confirm]: unused },
          {
            [confirm]: undefined,
            "handover:reopening-attempts": { fence: "v", approvals: [unused] },
          },
          { [latestKey]: undefined, [confirm]: renewed },
          { [importKey]: undefined, [confirm]: unused },
          {
            [importKey]: undefined,
            ["handover:execution:" + paused]: undefined,
          },
          { "migration:source": undefined },
          { "migration:source": { ...source, instruction: changed } },
          {
            [importKey]: undefined,
            "migration:source": { ...source, instruction: changed },
          },
          {
            [importKey]: {
              ...staged,
              order: { ...staged.order, target: other },
            },
            ["handover:approval:" + imported]: undefined,
          },
          { ["handover:execution:" + paused]: undefined },
          { "handover:receipt:5": before.storage["handover:receipt:2"] },
          { "handover:receipt:garbage": {} },
          { applied: other },
          { [confirm]: { ...committed, approvedAt: committed.approvedAt - 1 } },
          {
            [latestKey]: {
              ...committed,
              authority: {
                ...committed.authority,
                expires: committed.authority.expires + 1,
              },
            },
          },
          { [latestKey]: renewed, [confirm]: contradictory },
          {
            [latestKey]: renewed,
            [confirm]: undefined,
            "handover:reopening-attempts": {
              fence: "v",
              approvals: [contradictory],
            },
          },
        ])
          yield* refused(changes);

        // Repeated Import stagings are allowed. A 65th execution must not be
        // hidden by the Workerd prefix scan, even if all its keys decode.
        const extra: Record<string, unknown> = {};
        for (let i = 0; i < 62; i++) {
          const digest = i.toString(16).padStart(64, "0");
          extra["handover:execution:" + digest] = { ...staged, digest };
          if (i === 60) yield* read(extra, 200);
        }
        yield* refused(extra);
      }),
    ),
  30_000,
);

test(
  "signed active inspection requires a scoped coordinator and retains later legacy receipts",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        const paused = yield* site.run(pause, site.paused);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        const { storage } = yield* site.snapshot;
        const legacy = {
          ...storage,
          ["handover:execution:" + imported]: undefined,
        };
        yield* site.loadSnapshot(legacy);
        for (const [step, pin] of [
          [pause, paused],
          [activate, active],
        ] as const) {
          yield* site.pinReceipt(step);
          const response = yield* site.readReceipt(operator, pin);
          expect(response.status).toBe(409);
          expect(
            yield* Effect.promise<unknown>(() => response.json()),
          ).toMatchObject({
            importExecution: "unverified",
            order: pin,
            receipt: storage["handover:receipt:" + step.epoch],
          });
        }
        const idle = {
          _tag: "idle",
          staticScope: scope,
          generation: site.first.generation,
          live: site.first.current,
          liveEvidence: site.first.currentEvidence,
        };
        for (const state of [
          undefined,
          { ...idle, staticScope: "example/elsewhere/production" },
          { ...idle, generation: site.first.generation + 1 },
          { ...idle, live: site.applied.plan.release },
          {
            ...idle,
            _tag: "reserved",
            scope: "example/elsewhere/production",
            operation: site.applied.operation,
            plan: site.applied.plan,
            requester,
          },
        ]) {
          yield* site.loadSnapshot({ ...storage, state });
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
        }
      }),
    ),
  30_000,
);

test(
  "a whole idle snapshot cannot conceal Start under the imported operation label",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, send } = yield* activateSite(site, host);
        const { target } = yield* access(
          host,
          keys,
          site.state.generation,
          site.applied.operation,
        );
        const idle = (yield* site.snapshot).storage["state"];
        yield* send(agent, "Request", target);
        yield* send(reviewer, "Approve", target);
        yield* send(runner, "Start", target);
        const { storage } = yield* site.snapshot;
        expect(storage["Start:" + target.operation]).toBeDefined();
        yield* site.loadSnapshot({ ...storage, state: idle });
        const before = yield* site.snapshot;
        const refusal = yield* site.readReceipt(operator, active);
        expect(refusal.status).toBe(409);
        expect(yield* Effect.promise(() => refusal.text())).toBe("");
        expect(yield* site.snapshot).toEqual(before);
        yield* site.loadSnapshot({
          ...storage,
          applied: { ...target, generation: target.generation + 1 },
          appliedAt: yield* Clock.currentTimeMillis,
        });
        expect((yield* site.readReceipt(operator, active)).status).toBe(409);
        yield* site.loadSnapshot(storage);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
      }),
    ),
  30000,
);
