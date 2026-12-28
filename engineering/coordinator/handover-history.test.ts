import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import {
  activate,
  covered,
  decodeRecord,
  drill,
  execution,
  pause,
  restore,
} from "./approval-site-fixture.ts";
import { Environment } from "./environment.ts";
import { type HandoverApproval } from "./handover-approval.ts";
import {
  human as operator,
  reviewer,
  agent,
  runner,
} from "./signed-fixture.ts";

type Approval = typeof HandoverApproval.Type;
const at = (approval: Approval, approvedAt: number, expires: number) => ({
  ...approval,
  approvedAt,
  authority: { ...approval.authority, expires },
});
const admit = (approval: Approval, approvedAt: number, expires: number) => {
  const saved = at(approval, approvedAt, expires);
  return {
    ["handover:execution:" + approval.digest]: saved,
    ["handover:approval:" + approval.digest]: saved,
  };
};

test(
  "a signed receipt needs a feasible sequence of approval windows, with independent support for each reopening stamp",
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
        const pin = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: site.first,
        });
        const backup = yield* site.stage(restore, covered);
        yield* site.pinReceipt(restore);
        const before = yield* site.snapshot;
        const initial = yield* decodeRecord(execution(before, imported));
        const stopped = yield* decodeRecord(execution(before, paused));
        const opened = yield* decodeRecord(execution(before, active));
        const closed = yield* decodeRecord(execution(before, pin));
        const alternate = yield* decodeRecord({
          ...closed,
          digest: backup,
          order: { ...closed.order, approval: covered },
        });
        const confirm = "handover:reopening";
        const attempts = "handover:reopening-attempts";
        const original = "handover:approval:" + pin;
        const other = "handover:approval:" + backup;
        const history = {
          ...before.storage,
          ...admit(initial, 10, 20),
          ...admit(stopped, 30, 40),
          ...admit(opened, 50, 60),
          ...admit(closed, 70, 80),
          [confirm]: at(closed, 70, 80),
        };
        const read = Effect.fnUntraced(function* (
          changes: Record<string, unknown>,
          status: number,
        ) {
          yield* site.loadSnapshot({ ...history, ...changes });
          const saved = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, pin);
          expect(response.status).toBe(status);
          expect(yield* site.snapshot).toEqual(saved);
          return response;
        });
        const good = yield* read({}, 200);
        expect(yield* Effect.promise<unknown>(() => good.json())).toMatchObject(
          {
            approvedAt: 70,
            reopening: { _tag: "Confirmed", stamp: pin + ":70" },
          },
        );
        // Approvals may predate earlier steps if they can still be used in order.
        yield* read({ ...admit(stopped, 1, 11), ...admit(opened, 2, 11) }, 200);
        yield* read(
          { [other]: at(alternate, 62, 71), [confirm]: at(alternate, 62, 71) },
          200,
        );
        yield* read({ [original]: at(closed, 89, 99) }, 200);
        // Renewals between interleaved attempts do not have to postdate
        // another digest's most recent use, only their own predecessor.
        const interleaved = yield* read(
          {
            [confirm]: undefined,
            [other]: at(alternate, 92, 99),
            [original]: at(closed, 84, 95),
            [attempts]: {
              fence: "v",
              approvals: [
                at(alternate, 62, 90),
                at(closed, 84, 95),
                at(alternate, 75, 97),
              ],
            },
          },
          409,
        );
        expect(
          yield* Effect.promise<unknown>(() => interleaved.json()),
        ).toMatchObject({ reopeningEvidence: "unverified" });
        for (const changes of [
          {
            ...admit(opened, 75, 90),
            [confirm]: at(closed, 72, 81),
            [original]: at(closed, 84, 91),
          },
          {
            ...admit(closed, 10, 80),
            [confirm]: at(closed, 30, 81),
            [original]: at(closed, 90, 99),
          },
          {
            [confirm]: undefined,
            [other]: at(alternate, 90, 99),
            [attempts]: {
              fence: "v",
              approvals: [at(alternate, 62, 99), at(alternate, 68, 99)],
            },
          },
          { appliedAt: 35 },
          admit(stopped, 1, 10),
          admit(opened, 20, 30),
          { ...admit(stopped, 1, 11), ...admit(opened, 2, 10) },
          { ...admit(closed, 40, 50), [confirm]: at(closed, 40, 50) },
          {
            ...admit(opened, 10, 60),
            ["handover:approval:" + active]: at(opened, 20, 60),
          },
          { [other]: at(alternate, 62, 70), [confirm]: at(alternate, 62, 70) },
          { [other]: at(alternate, 68, 99), [confirm]: at(alternate, 62, 99) },
          {
            [other]: at(alternate, 81, 90),
            [confirm]: undefined,
            [attempts]: {
              fence: "v",
              approvals: [at(alternate, 81, 90), at(closed, 70, 80)],
            },
          },
        ]) {
          const response = yield* read(changes, 409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
        }
        for (const [approval, key] of [
          [closed, original],
          [alternate, other],
        ] as const) {
          const displaced = at(approval, 72, 81);
          for (const saved of [
            { [confirm]: displaced },
            {
              [confirm]: undefined,
              [attempts]: { fence: "v", approvals: [displaced] },
            },
          ]) {
            const response = yield* read(
              { ...saved, [key]: at(approval, 84, 91) },
              409,
            );
            expect(
              yield* Effect.promise<unknown>(() => response.json()),
            ).toEqual({
              order: pin,
              approvedAt: 70,
              receipt: before.storage["handover:receipt:3"],
              reopeningEvidence: "unverified",
            });
          }
        }
      }),
    ),
  30_000,
);

test(
  "the first pending or acknowledged switch cannot replace the verified import before observation",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        yield* site.pinReceipt(activate);
        const { storage } = yield* site.snapshot;
        const first = yield* Schema.decodeUnknownEffect(
          Environment.definition.state,
        )(storage["state"]);
        const applied = site.applied;
        const executing = {
          ...first,
          ...applied,
          _tag: "executing",
          requester: agent,
          verifier: reviewer,
          approver: operator,
          executor: runner,
        };
        const check = Effect.fnUntraced(function* (
          changes: Record<string, unknown>,
          status: number,
        ) {
          yield* site.loadSnapshot({ ...storage, ...changes });
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(status);
          if (status === 409)
            expect(yield* Effect.promise(() => response.text())).toBe("");
        });
        const appliedAt = yield* Clock.currentTimeMillis;
        yield* check({ state: executing, pending: applied }, 200);
        yield* check({ state: executing, applied, appliedAt }, 200);
        for (const invalid of [undefined, 0, "timestamp", appliedAt + 90_000])
          yield* check({ state: executing, applied, appliedAt: invalid }, 409);
        const recovery = {
          ...site.earlier,
          operation: "recover",
          generation: applied.generation + 1,
        };
        const recovering = {
          ...first,
          ...recovery,
          _tag: "recovering",
          failed: true,
          verifier: reviewer,
          executor: operator,
        };
        const retry = {
          ...executing,
          operation: "retry",
          generation: applied.generation + 1,
          failed: true,
        };
        for (const state of [recovering, retry])
          yield* check({ state, applied, appliedAt }, 200);
        yield* check({ state: recovering, applied: recovery, appliedAt }, 200);
        for (const change of [
          { live: applied.plan.release },
          { liveEvidence: applied.plan.evidence },
          {
            previous: {
              release: applied.plan.release,
              evidence: applied.plan.evidence,
            },
          },
        ]) {
          yield* check({ state: { ...first, ...change } }, 409);
          for (const state of [executing, recovering, retry])
            yield* check(
              { state: { ...state, ...change }, applied, appliedAt },
              409,
            );
          yield* check(
            {
              state: { ...recovering, ...change },
              applied: recovery,
              appliedAt,
            },
            409,
          );
        }
      }),
    ),
  30_000,
);
