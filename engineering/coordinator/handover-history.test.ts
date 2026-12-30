import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation, State } from "../../src/release/index.ts";
import {
  activate,
  activateSite,
  covered,
  decodeRecord,
  deliverAfterActivate,
  drill,
  execution,
  pause,
  publish,
  restore,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import { type HandoverApproval } from "./handover-approval.ts";
import { Authority, JournalEntry, RecoveryReceipt } from "./journal.ts";
import {
  access,
  agent,
  reviewer,
  runner,
  human as operator,
  observer,
  scope,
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
    drill((site, host) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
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
        // Retime the supplemental Import comparison with the execution.
        const importAt = (decision: Approval) => ({
          ...admit(decision, 10, 20),
          "migration:current-import": {
            execution: at(decision, 10, 20),
            rawOrder: imported,
            version: site.firstVersion,
          },
        });
        const history = {
          ...before.storage,
          ...importAt(initial),
          ...admit(stopped, 30, 40),
          ...admit(opened, 50, 60),
          ...admit(closed, 70, 80),
          "handover:restore-order": pin,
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
        // The synthetic times contradict the original R2 stamp. Only after
        // a later pilot release can we inspect these historical windows.
        yield* read({}, 409);
        yield* publish(site, host);
        const replaced = (decision: Approval) => ({
          ...decision,
          authority: {
            ...decision.authority,
            policyVersion: Authority.fields.policyVersion.make("changed"),
          },
        });
        // The same version cannot return after another execution or
        // attempt used its replacement, even if the windows overlap.
        for (const patch of [
          admit(replaced(stopped), 30, 40),
          admit(replaced(opened), 50, 60),
          {
            [confirm]: undefined,
            [other]: at(replaced(alternate), 70, 80),
            [attempts]: {
              fence,
              approvals: [
                at(closed, 70, 80),
                at(replaced(alternate), 70, 80),
                at(closed, 71, 80),
              ],
            },
            [original]: at(closed, 71, 80),
          },
          { ["handover:approval:" + paused]: at(replaced(stopped), 45, 50) },
        ]) {
          const denied = yield* read(patch, 409);
          expect(yield* Effect.promise(() => denied.text())).toBe("");
        }
        // A single replacement between Import and Pause is feasible.
        yield* read(importAt(replaced(initial)), 200);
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
              fence,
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
              fence,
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
              fence,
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
              [attempts]: { fence, approvals: [displaced] },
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
  "an idle tag cannot conceal a signed reservation but a real Cancel clears it",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, send } = yield* activateSite(site, host);
        yield* send(agent, "Request");
        const { storage } = yield* site.snapshot;
        const reserved = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.reserved,
        )(storage["state"]);
        const admitted = "admit:" + reserved.operation;
        const cancelled = "Cancel:" + reserved.operation;
        expect(storage[admitted]).toBeDefined();
        expect(storage[cancelled]).toBeUndefined();
        for (const state of [
          { ...reserved, _tag: "idle" },
          { ...reserved, approver: reviewer },
          { ...reserved, plan: { ...reserved.plan, executor: runner } },
        ]) {
          yield* site.loadSnapshot({ ...storage, state });
          const before = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot(storage);
        yield* send(operator, "Cancel");
        const after = (yield* site.snapshot).storage;
        expect(after[admitted]).toEqual(storage[admitted]);
        expect(after[cancelled]).toBeDefined();
        expect(after["state"]).toMatchObject({ _tag: "idle" });
        expect(after["state"]).not.toHaveProperty("operation");
      }),
    ),
  30_000,
);

test(
  "pending and acknowledged switches require independent admission before Observe",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const { storage } = yield* site.snapshot;
        const executing = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.executing,
        )(storage["state"]);
        const check = Effect.fnUntraced(function* (
          changes: Record<string, unknown>,
          status: 200 | 409 = 409,
        ) {
          yield* site.loadSnapshot({ ...storage, ...changes });
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(status);
          if (status === 409)
            expect(yield* Effect.promise(() => response.text())).toBe("");
        });
        const appliedAt = yield* Schema.decodeUnknownEffect(Schema.Natural)(
          storage["appliedAt"],
        );
        const start = "Start:" + live.operation;
        const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage[start],
        );
        const admission = yield* decodeRecord(
          storage["handover:execution:" + active],
        );
        const rotated = {
          ...admission,
          authority: { ...admission.authority, policyVersion: "rotated" },
        };
        // A prior policy cannot come back for Request or Start.
        const activateRotated = {
          ["handover:execution:" + active]: rotated,
          ["handover:approval:" + active]: rotated,
        };
        yield* check(activateRotated);
        const expired = {
          ...entry,
          authority: { ...entry.authority, expires: admission.approvedAt },
        };
        const before = { applied: site.applied, appliedAt: undefined };
        const requestKey = "admit:" + live.operation;
        const approveKey = "Approve:" + live.operation;
        const decode = Schema.decodeUnknownEffect(JournalEntry);
        const request = yield* decode(storage[requestKey]);
        const approval = yield* decode(storage[approveKey]);
        const base = yield* Schema.decodeEffect(
          Environment.definition.state.cases.reserved,
        )({
          ...executing,
          _tag: "reserved",
          generation: site.applied.generation,
        });
        // Rewind both journal indexes with each simulated phase.
        expect(storage["count"]).toBe(3);
        const reserved = {
          ...before,
          count: 1,
          "order:2": undefined,
          "order:3": undefined,
          [start]: undefined,
          [approveKey]: undefined,
          state: base,
        };
        const approved = {
          ...before,
          count: 2,
          "order:3": undefined,
          [start]: undefined,
          state: { ...base, _tag: "approved", approver: executing.approver },
        };
        yield* check({ ...reserved, ...activateRotated });
        yield* check({ ...reserved, [approveKey]: approval });
        yield* check({
          ...approved,
          [approveKey]: {
            ...approval,
            authority: { ...approval.authority, policyVersion: "other" },
          },
        });
        for (const phase of [reserved, approved]) {
          yield* check(phase, 200);
          yield* check({
            ...phase,
            [requestKey]: {
              ...request,
              authority: {
                ...request.authority,
                expires: admission.approvedAt,
              },
            },
          });
          yield* check({ ...phase, ["Cancel:" + live.operation]: {} });
        }
        yield* check({ ...before, pending: { ...live, executor: runner } });
        yield* check({
          applied: { ...live, plan: { ...live.plan, actor: agent } },
        });
        for (const stage of [before, { ...before, pending: live }, {}]) {
          yield* check(stage, 200);
          for (const patch of [
            { [start]: undefined },
            { [start]: expired },
            { ["Observe:" + live.operation]: {} },
            { ["refresh:" + live.operation]: {} },
            { state: { ...executing, executor: observer } },
            { state: { ...executing, live: live.plan.release } },
            { state: { ...executing, liveEvidence: live.plan.evidence } },
            { state: { ...executing, previous: undefined } },
          ])
            yield* check({ ...stage, ...patch });
        }
        for (const invalid of [undefined, 0, "timestamp", appliedAt + 90_000])
          yield* check({ appliedAt: invalid });
        yield* site.loadSnapshot(storage);
        const reconciled = yield* site.candidate.recovery(
          operator,
          "Reconcile",
          live,
          "3",
        );
        expect(reconciled.status).toBe(200);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const key = "recovery:reconcile:" + live.operation;
        const saved = (yield* site.snapshot).storage;
        const receipt = yield* Schema.decodeUnknownEffect(RecoveryReceipt)(
          saved[key],
        );
        for (const change of [
          { target: site.applied },
          { acknowledgedAt: appliedAt - 1 },
        ])
          yield* check({ [key]: { ...receipt, ...change } });
        yield* check({ ...before, [key]: receipt });
        yield* site.loadSnapshot(saved);
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: true,
        });
        yield* send(observer, "Observe", live);
      }),
    ),
  30_000,
);

test.each(["failed promotion", "healthy promotion", "failed rollback"])(
  "after a failed cutover, a %s must agree with the retained site",
  (scenario) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const observe = Effect.fnUntraced(function* (
          target: typeof Target.Type,
          healthy: boolean,
        ) {
          yield* site.put(scope + "/observation", {
            observer,
            target,
            healthy,
            observedAt: yield* Clock.currentTimeMillis,
          });
          yield* send(observer, "Observe", target);
        });
        yield* observe(live, false);
        const rollback = scenario === "failed rollback";
        const { plan } = site.applied;
        if (!plan.evidence)
          return yield* Effect.die("Missing imported evidence");
        const next = rollback
          ? yield* Schema.decodeEffect(Target)({
              scope,
              operation: "recover",
              generation: live.generation,
              plan: { ...plan, id: plan.evidence },
            })
          : (yield* access(
              host,
              keys,
              Generation.make(live.generation),
              Target.fields.operation.make("retry"),
            )).target;
        if (rollback) {
          yield* send(operator, "Rollback", next);
        } else {
          yield* send(agent, "Request", next);
          yield* send(reviewer, "Approve", next);
          yield* send(runner, "Start", next);
        }
        yield* send(rollback ? operator : runner, "Deliver", next);
        const applied = yield* Schema.decodeEffect(Target)({
          ...next,
          generation: next.generation + 1,
        });
        const healthy = scenario === "healthy promotion";
        yield* observe(applied, healthy);
        const { storage } = yield* site.snapshot;
        const state = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.idle,
        )(storage["state"]);
        const changed = healthy
          ? {
              previous: {
                release: applied.plan.release,
                evidence: applied.plan.evidence,
              },
            }
          : { live: rollback ? live.plan.release : applied.plan.release };
        yield* site.loadSnapshot({
          ...storage,
          state: { ...state, ...changed },
        });
        const initial = yield* site.snapshot;
        const denied = yield* site.readReceipt(operator, active);
        expect(denied.status).toBe(409);
        expect(yield* Effect.promise(() => denied.text())).toBe("");
        expect(yield* site.snapshot).toEqual(initial);
      }),
    ),
  30_000,
);

test(
  "a refresh may follow Start but must precede dispatch, and a second failure preserves the first recovery slot",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { generation, current, currentEvidence } = site.state;
        if (!currentEvidence)
          return yield* Effect.die("Missing imported evidence");
        const initial = State.make({
          generation,
          current,
          currentEvidence,
          previous: null,
        });
        const { active, live, send } = yield* deliverAfterActivate(
          site,
          host,
          initial,
        );
        const report = Effect.fnUntraced(function* (
          target: typeof Target.Type,
          healthy: boolean,
        ) {
          const observedAt = yield* Clock.currentTimeMillis;
          yield* site.put(scope + "/observation", {
            observer,
            target,
            healthy,
            observedAt,
          });
          return observedAt;
        });
        yield* report(live, true);
        yield* send(observer, "Observe", live);
        const { target: next, post } = yield* access(
          host,
          keys,
          Generation.make(live.generation),
          Target.fields.operation.make("next"),
        );
        yield* send(agent, "Request", next);
        yield* send(reviewer, "Approve", next);
        yield* send(runner, "Start", next);
        const observedAt = yield* report(live, true);
        expect(
          (yield* post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);

        const check = Effect.fnUntraced(function* (
          storage: Record<string, unknown>,
          status: 200 | 409,
        ) {
          yield* site.loadSnapshot(storage);
          const before = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(status);
          if (status === 409)
            expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* site.snapshot).toEqual(before);
        });
        const waiting = (yield* site.snapshot).storage;
        const pending = yield* Schema.decodeEffect(Target)({
          ...next,
          generation: next.generation + 1,
        });
        // A replaced version can still be compared across both Starts.
        // A second delegation needs its own ID in those same rules.
        const decode = Schema.decodeUnknownEffect(JournalEntry);
        const first = yield* decode(waiting["Start:" + live.operation]);
        const executing = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.executing,
        )(waiting["state"]);
        const earlier = first.authority;
        if (!earlier) return yield* Effect.die("Missing first Start");
        const retained = { ...waiting };
        for (const phase of ["admit", "Approve", "Start"]) {
          const key = phase + ":" + next.operation;
          const row = yield* decode(waiting[key]);
          retained[key] = {
            ...row,
            authority: {
              ...row.authority,
              policyVersion: earlier.policyVersion,
            },
          };
        }
        yield* check(retained, 409);
        const requestKey = "admit:" + next.operation;
        const request = yield* decode(retained[requestKey]);
        retained[requestKey] = {
          ...request,
          authority: {
            ...request.authority,
            delegation: { ...request.authority?.delegation, id: "another" },
          },
        };
        yield* check(retained, 200);
        const nextAdmission = yield* decode(retained[requestKey]);
        const proposed = nextAdmission.input.action;
        if (proposed._tag !== "Request" || !proposed.proof)
          return yield* Effect.die("Missing open promotion proof");
        // Even when all the other copies agree, an open command cannot
        // reuse the applied promotion's digest for different evidence.
        const changedPlan = { ...next.plan, id: live.plan.id };
        const collided: Record<string, unknown> = {
          ...retained,
          state: { ...executing, plan: changedPlan },
        };
        for (const phase of ["admit", "Approve", "Start"]) {
          const key = phase + ":" + next.operation;
          const row = yield* decode(retained[key]);
          const delegation = row.authority?.delegation;
          collided[key] = {
            ...row,
            authority: delegation
              ? {
                  ...row.authority,
                  delegation: { ...delegation, plan: changedPlan },
                }
              : row.authority,
            input: {
              ...row.input,
              plan: changedPlan,
              action:
                phase === "admit"
                  ? {
                      ...proposed,
                      proof: { ...proposed.proof, promotionId: live.plan.id },
                    }
                  : row.input.action,
            },
          };
        }
        yield* check(collided, 409);
        const start = "Start:" + next.operation;
        for (const saved of [retained, waiting]) {
          const row = yield* decode(saved[start]);
          for (const actor of [observer, "service:other.access"])
            yield* check(
              {
                ...saved,
                state: { ...executing, executor: actor },
                [start]: { ...row, input: { ...row.input, actor } },
              },
              409,
            );
        }
        yield* check({ ...waiting, pending }, 200);
        for (const action of ["Start", "Approve", "admit"]) {
          const key = action + ":" + next.operation;
          const decision = yield* Schema.decodeUnknownEffect(JournalEntry)(
            waiting[key],
          );
          const authority = decision.authority;
          if (!authority) return yield* Effect.die("Missing signed admission");
          // A shortened token may still allow the earlier Start. A
          // different delegation under the same rules is contradictory.
          if (action === "admit") {
            const changed = {
              ...authority,
              delegation: { ...authority.delegation, expires: observedAt },
            };
            yield* check(
              { ...waiting, [key]: { ...decision, authority: changed } },
              409,
            );
          }
          const expired = { ...authority, expires: observedAt };
          const started = {
            ...waiting,
            [key]: { ...decision, authority: expired },
          };
          yield* check(started, 200);
          yield* check({ ...started, pending }, 409);
        }
        yield* site.loadSnapshot(waiting);
        yield* send(runner, "Deliver", next);
        yield* report(pending, false);
        yield* send(observer, "Observe", pending);
        const { storage } = yield* site.snapshot;
        const state = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.idle,
        )(storage["state"]);
        expect(state.previous).toEqual({
          release: site.applied.plan.release,
          evidence: currentEvidence,
        });
        yield* check(
          { ...storage, state: { ...state, previous: undefined } },
          409,
        );
        yield* check(
          {
            ...storage,
            state: {
              ...state,
              previous: {
                release: site.earlier.plan.release,
                evidence: site.earlier.plan.evidence,
              },
            },
          },
          409,
        );
      }),
    ),
  30_000,
);

test.each([false, true])(
  "replacing identical rules permits refresh but cannot revive Start for dispatch (prior rotation %s)",
  (rotated) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const client = yield* access(
          host,
          keys,
          Generation.make(live.generation),
          Target.fields.operation.make("next"),
        );
        const { target, post, configure, rules } = client;
        const healthy = Effect.gen(function* () {
          const observedAt = yield* Clock.currentTimeMillis;
          yield* site.put(scope + "/observation", {
            observer,
            target: live,
            healthy: true,
            observedAt,
          });
          return observedAt;
        });
        yield* healthy;
        yield* send(observer, "Observe", live);
        if (rotated) yield* configure(rules);
        yield* send(agent, "Request", target);
        yield* send(reviewer, "Approve", target);
        yield* send(runner, "Start", target);
        yield* configure(rules);
        const observedAt = yield* healthy;
        expect(
          (yield* post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        expect(
          (yield* post(runner, { target, action: "Deliver" }, scope, "3"))
            .status,
        ).toBe(403);
        const { storage } = yield* site.snapshot;
        yield* site.loadSnapshot({
          ...storage,
          pending: { ...target, generation: target.generation + 1 },
        });
        const initial = yield* site.snapshot;
        const refused = yield* site.readReceipt(operator, active);
        expect(refused.status).toBe(409);
        expect(yield* Effect.promise(() => refused.text())).toBe("");
        expect(yield* site.snapshot).toEqual(initial);
        yield* site.loadSnapshot({
          ...storage,
          applied: { ...target, generation: target.generation + 1 },
          appliedAt: yield* Clock.currentTimeMillis,
        });
        expect((yield* site.readReceipt(operator, active)).status).toBe(409);
      }),
    ),
  30_000,
);

test.each([
  "healthy",
  "failed",
  "imported slot",
  "consumed slot",
  "two failures",
])(
  "rollback proof generations agree with the retained slots after a switch (%s)",
  (scenario) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const failed = scenario === "failed" || scenario === "imported slot";
        const imported = scenario === "imported slot";
        const consumed = scenario === "consumed slot";
        const twice = scenario === "two failures";
        const { active, live, send } = yield* imported
          ? activateSite(site, host)
          : deliverAfterActivate(site, host);
        const observe = Effect.fnUntraced(function* (
          target: typeof Target.Type,
          healthy: boolean,
        ) {
          yield* site.put(scope + "/observation", {
            observer,
            target,
            healthy,
            observedAt: yield* Clock.currentTimeMillis,
          });
          yield* send(observer, "Observe", target);
        });
        const archive = Effect.fnUntraced(function* ({
          target,
          html,
          bytes,
        }: typeof site.candidate) {
          const store = yield* host.bucket;
          yield* site.stageBundle(target.plan.release, html);
          yield* Effect.promise(() =>
            store.put("verified/" + target.plan.evidence, bytes),
          );
        });
        const advance = Effect.fnUntraced(function* (
          base: typeof Target.Type,
          operation: string,
          healthy: boolean,
        ) {
          const client = yield* access(
            host,
            keys,
            Generation.make(base.generation),
            Target.fields.operation.make(operation),
          );
          const { target } = client;
          yield* archive(client);
          yield* send(agent, "Request", target);
          yield* send(reviewer, "Approve", target);
          yield* send(runner, "Start", target);
          yield* send(runner, "Deliver", target);
          const next = yield* Schema.decodeEffect(Target)({
            ...target,
            generation: target.generation + 1,
          });
          yield* observe(next, healthy);
          return next;
        });
        const reject = Effect.gen(function* () {
          const initial = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(409);
          expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* site.snapshot).toEqual(initial);
        });
        const recover = Effect.fnUntraced(function* (
          base: typeof Target.Type,
          target: typeof Target.Type,
          operation: string,
        ) {
          const { plan } = target;
          if (!plan.evidence) return yield* Effect.die("Missing predecessor");
          const reserved = yield* Schema.decodeEffect(Target)({
            scope,
            operation,
            generation: base.generation,
            plan: { ...plan, id: plan.evidence },
          });
          const idle = (yield* site.snapshot).storage["state"];
          yield* send(operator, "Rollback", reserved);
          const { storage } = yield* site.snapshot;
          yield* site.loadSnapshot({ ...storage, state: idle });
          yield* reject;
          yield* site.loadSnapshot(storage);
          return reserved;
        });
        const deliver = Effect.fnUntraced(function* (
          reserved: typeof Target.Type,
          healthy: boolean,
        ) {
          yield* send(operator, "Deliver", reserved);
          const target = yield* Schema.decodeEffect(Target)({
            ...reserved,
            generation: reserved.generation + 1,
          });
          yield* observe(target, healthy);
          return target;
        });
        if (!imported) {
          yield* archive(site.candidate);
          yield* observe(live, true);
        }
        const first = imported
          ? yield* deliver(
              yield* recover(site.applied, site.earlier, "immediate-recovery"),
              true,
            )
          : live;
        const second = yield* advance(first, "second", !twice);
        const base = consumed
          ? yield* deliver(yield* recover(second, first, "return"), true)
          : second;
        const applied =
          failed || consumed || twice
            ? yield* advance(base, "third", false)
            : base;
        if (failed) {
          const { storage } = yield* site.snapshot;
          const state = yield* Schema.decodeUnknownEffect(
            Environment.definition.state.cases.idle,
          )(storage["state"]);
          const previous = {
            release: applied.plan.release,
            evidence: applied.plan.evidence,
          };
          yield* site.loadSnapshot({
            ...storage,
            state: { ...state, previous },
          });
          yield* reject;
          yield* site.loadSnapshot(storage);
        }
        const reserved = yield* recover(
          applied,
          failed ? second : first,
          "recover",
        );
        const { storage } = yield* site.snapshot;
        const key = "admit:" + reserved.operation;
        const decode = Schema.decodeUnknownEffect(JournalEntry);
        const action = (yield* decode(storage[key])).input.action;
        if (action._tag !== "Rollback")
          return yield* Effect.die("Missing rollback");
        const distance = consumed ? 4 : twice ? 3 : 2;
        expect(action.proof.generation + distance).toBe(reserved.generation);
        const altered = Effect.fnUntraced(function* (
          saved: typeof storage,
          patch: object,
          slot: string = key,
        ) {
          const row = yield* decode(saved[slot]);
          const { input } = row;
          if (input.action._tag !== "Rollback")
            return yield* Effect.die("Missing rollback");
          const proof = { ...input.action.proof, ...patch };
          const changed = { ...input, action: { ...input.action, proof } };
          yield* site.loadSnapshot({
            ...saved,
            [slot]: { ...row, input: changed },
          });
          yield* reject;
        });
        // After two failed promotions, the next generation is in range
        // for rollback but belongs to a different Request.
        for (const generation of [
          site.state.generation - 1,
          ...(failed ? [site.state.generation] : []),
          ...(consumed
            ? [reserved.generation - 3, reserved.generation - 2]
            : []),
          ...(twice ? [action.proof.generation + 1] : []),
          reserved.generation - 1,
        ])
          yield* altered(storage, { generation });
        const digest = { promotionId: "e".repeat(64) };
        yield* altered(storage, digest);
        yield* site.loadSnapshot(storage);
        const attempted = yield* deliver(reserved, twice);
        const settled = (yield* site.snapshot).storage;
        yield* altered(settled, digest);
        yield* altered(settled, { verifier: "user:other" });
        if (twice) return;
        yield* site.loadSnapshot(settled);
        const retry = yield* recover(attempted, base, "retry");
        const repeated = (yield* site.snapshot).storage;
        const name = "admit:" + retry.operation;
        const again = (yield* decode(repeated[name])).input.action;
        if (again._tag !== "Rollback")
          return yield* Effect.die("Missing second rollback");
        // A retry needs identical evidence. Different rollback targets
        // cannot share the same promotion command digest.
        const conflict =
          again.proof.id === action.proof.id
            ? "e".repeat(64)
            : action.proof.promotionId;
        yield* altered(
          repeated,
          { generation: again.proof.generation - 1 },
          name,
        );
        yield* altered(repeated, { promotionId: conflict }, name);
      }),
    ),
  30_000,
);
