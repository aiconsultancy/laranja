import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import {
  activate,
  activateSite,
  backup,
  covered,
  decodeRecord,
  drill,
  signedImports,
  execution,
  pause,
  requester,
  restore,
  restorePaused,
  type Site,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import { committedApprovals, validDecision } from "./handover-approval.ts";
import { transitionReceipts, type InspectionStore } from "./handover.ts";
import { JournalEntry } from "./journal.ts";
import { sha256 } from "./proof.ts";
import { reopeningRecord } from "./reopening.ts";
import {
  agent,
  human as operator,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";
import { applyOrigin, readOrigin } from "./static-origin.ts";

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
        const fence = (yield* site.readRelease).version;
        const pin = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: site.first,
        });
        const snapshot = yield* site.snapshot;
        const committed = yield* decodeRecord(execution(snapshot, pin));
        const key = "handover:execution:" + pin;
        const records = new Map(Object.entries(snapshot.storage));
        records.set("handover:restore-order", pin);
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
          records.set(attempts, { fence, approvals: [borrowed] });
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
          records.set(attempts, { fence, approvals: [invalid] });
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
          records.set(attempts, { fence, approvals: [invalid] });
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
        records.set(attempts, { fence, approvals: [committed] });
        expect(
          (yield* Effect.flip(
            reopeningRecord(records, undefined, site.firstVersion, now),
          )).status,
        ).toBe(409);
        records.delete(attempts);
        records.set(attempts, { fence, approvals: [winning, winning] });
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
        const version = (yield* site.readRelease).version;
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
          yield* site.loadSnapshot({
            ...before.storage,
            ...(changes[confirm] !== undefined ||
            "handover:reopening-attempts" in changes
              ? { "handover:restore-order": pin }
              : {}),
            ...changes,
          });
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
            "handover:restore-order": pin,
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
          const step = {
            ...staged,
            digest: displaced,
            order: { ...staged.order, target, instruction },
          };
          return {
            "migration:executed-imports": signedImports(imported, displaced),
            ["handover:execution:" + displaced]: step,
            ["handover:approval:" + displaced]: step,
          };
        };
        // Reusing a pilot operation label alone is legitimate. A single
        // evidence ID cannot name two releases across earlier stagings.
        yield* read(
          earlier(site.first.generation - 1, site.earlier.plan.release),
          200,
        );
        const reversed = yield* read(
          {
            ...earlier(site.first.generation - 1, site.earlier.plan.release),
            "migration:executed-imports": signedImports(displaced, imported),
          },
          409,
        );
        expect(
          yield* Effect.promise<unknown>(() => reversed.json()),
        ).toMatchObject({ importExecution: "unverified" });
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
        yield* refused({ [confirm]: undefined });
        // The older closing digest cannot corroborate a stamp by itself.
        yield* refused({ [confirm]: undefined, "handover:restore-order": pin });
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
        yield* read({ [latestKey]: renewed }, 200);
        yield* refused({ [latestKey]: renewed, [confirm]: renewed });
        const unused = { ...committed, digest: "a".repeat(64) };
        for (const changes of [
          { [confirm]: unused },
          {
            [confirm]: undefined,
            "handover:reopening-attempts": {
              fence: version,
              approvals: [unused],
            },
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
              fence: version,
              approvals: [contradictory],
            },
          },
        ])
          yield* refused(changes);

        // Repeated Import stagings are allowed. A 65th execution must not be
        // hidden by the Workerd prefix scan, even if all its keys decode.
        const extra: Record<string, unknown> = {
          "migration:executed-imports": undefined,
        };
        for (let i = 0; i < 62; i++) {
          const digest = i.toString(16).padStart(64, "0");
          extra["handover:execution:" + digest] = { ...staged, digest };
          extra["handover:approval:" + digest] = { ...staged, digest };
          if (i === 60) {
            // A surviving staging pin requires its index. Pre-index writers
            // produced neither field and still support all 64 executions.
            const incomplete = yield* read(extra, 409);
            expect(
              yield* Effect.promise<unknown>(() => incomplete.json()),
            ).toMatchObject({ importExecution: "unverified" });
            extra["migration:current-import"] = undefined;
            yield* read(extra, 200);
          }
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

// Recreate the pre-guard history from signed direct decisions. Change the
// label throughout the coordinator journal, keeping the pilot records intact.
const legacyCollision = Effect.fnUntraced(function* (site: Site) {
  const { storage } = yield* site.snapshot;
  const state = yield* Schema.decodeUnknownEffect(Environment.definition.state)(
    storage["state"],
  );
  if (state._tag === "idle") return yield* Effect.die("Missing reservation");
  const { operation } = site.applied;
  const result: Record<string, unknown> = {
    ...storage,
    state: { ...state, operation },
  };
  for (const [index, prefix] of ["admit:", "Approve:", "Start:"].entries()) {
    const key = prefix + state.operation;
    if (storage[key] === undefined) break;
    const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(storage[key]);
    result[key] = undefined;
    result["order:" + (index + 1)] = prefix + operation;
    result[prefix + operation] = {
      ...entry,
      input: { ...entry.input, operation },
      receipt: { ...entry.receipt, operation },
    };
  }
  return result;
});

test(
  "a whole idle snapshot cannot conceal Start under the imported operation label",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* activateSite(site, host);
        const target = {
          ...site.candidate.target,
          operation: site.applied.operation,
        };
        const post = (who: string, action: string) =>
          site.candidate.post(who, { action, target }, scope, "3");
        const idle = (yield* site.snapshot).storage["state"];
        yield* send(operator, "Request");
        const reserved = yield* legacyCollision(site);
        yield* send(reviewer, "Approve");
        const approved = yield* legacyCollision(site);
        yield* send(runner, "Start");
        const storage = yield* legacyCollision(site);
        for (const [prior, who, action] of [
          [reserved, reviewer, "Approve"],
          [approved, runner, "Start"],
        ] as const) {
          yield* site.loadSnapshot(prior);
          yield* send(operator, "Request", target);
          if (action === "Start") yield* send(reviewer, "Approve", target);
          const initial = yield* site.snapshot;
          const response = yield* post(who, action);
          expect(response.status).toBe(409);
          expect(yield* site.snapshot).toEqual(initial);
          const cancelled = yield* send(operator, "Cancel", target);
          expect(
            yield* Effect.promise<unknown>(() => cancelled.json()),
          ).toEqual({
            result: "cancelled",
            actor: operator,
            delegator: null,
            operation: target.operation,
            generation: target.generation,
          });
          expect((yield* site.snapshot).storage["state"]).toEqual(idle);
        }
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
        yield* send(runner, "Start", target);
        const pending = yield* site.snapshot;
        expect((yield* post(runner, "Deliver")).status).toBe(409);
        expect(yield* site.snapshot).toEqual(pending);
        // The production origin checks generations, not operation reuse.
        // Reopen the same Start under that binding and verify no write.
        yield* host.restartWithOrigin;
        const origin = yield* host.origin;
        expect(
          yield* applyOrigin(origin, null, site.applied, Effect.void),
        ).toBe("applied");
        expect((yield* post(runner, "Deliver")).status).toBe(409);
        expect(yield* readOrigin(origin, scope)).toEqual(site.applied);
        yield* host.restart;
        expect(
          (yield* site.candidate.recovery(
            operator,
            "Reconcile",
            { ...live, operation: target.operation },
            "3",
          )).status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(pending);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);

        yield* site.loadSnapshot(reserved);
        const { policy } = site.staffed;
        yield* site.configure({
          ...site.staffed,
          policy: {
            ...policy,
            changeScope: { organizationId: "example", projectId: "app" },
            grants: policy.grants.map((grant) =>
              grant.team === "build"
                ? { ...grant, production: "Viewer" }
                : grant,
            ),
          },
        });
        const read = Effect.fnUntraced(function* (who: string) {
          const { post } = site.candidate;
          const response = yield* post(who, {}, scope, "3", "/_environment");
          expect(response.status).toBe(200);
          return yield* Schema.decodeUnknownEffect(EnvironmentView)(
            yield* Effect.promise<unknown>(() => response.json()),
          );
        });
        const view = yield* read(reviewer);
        expect(view.actions).toEqual([]);
        expect(view.blockers.join(" ")).toContain("labels");
        const available = yield* read(operator);
        expect(available.actions.map(({ action }) => action)).toEqual([
          "Cancel",
        ]);
        expect(available.blockers).toEqual(view.blockers);
        yield* site.loadSnapshot(storage);
        const inFlight = yield* read(operator);
        expect(inFlight.blockers).toEqual(view.blockers);
      }),
    ),
  30000,
);

test(
  "ResumeRollback cannot claim or dispatch a legacy Rollback under an imported label",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { live, send } = yield* activateSite(site, host);
        const plan = site.earlier.plan;
        if (!plan.evidence)
          return yield* Effect.die("Missing retained evidence");
        const rollback = yield* Schema.decodeEffect(Target)({
          ...site.candidate.target,
          plan: { ...plan, id: plan.evidence },
        });
        yield* send(operator, "Rollback", rollback);
        yield* site.loadSnapshot(yield* legacyCollision(site));
        const prior = { ...rollback, operation: site.applied.operation };
        yield* send(operator, "Rollback", prior);
        const target = { ...prior, generation: live.generation };
        yield* site.configure({
          ...site.staffed,
          revoked: [operator],
          rollbackRecovery: {
            target,
            successor: requester,
            expires: (yield* Clock.currentTimeMillis) + 60_000,
          },
        });
        const resume = site.candidate.recovery(
          requester,
          "ResumeRollback",
          target,
          "3",
        );
        const waiting = (yield* site.snapshot).storage;
        yield* site.loadSnapshot({
          ...waiting,
          "migration:executed-imports": undefined,
        });
        const damaged = yield* site.snapshot;
        expect((yield* resume).status).toBe(409);
        expect(yield* site.snapshot).toEqual(damaged);
        yield* site.loadSnapshot(waiting);
        const pending = yield* site.snapshot;
        expect((yield* resume).status).toBe(409);
        expect(yield* site.snapshot).toEqual(pending);
        yield* host.restart;
        expect((yield* resume).status).toBe(409);
        expect(
          (yield* site.candidate.recovery(requester, "Reconcile", target, "3"))
            .status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(pending);
      }),
    ),
  30_000,
);
