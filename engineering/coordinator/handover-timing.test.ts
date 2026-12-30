import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation, State } from "../../src/release/index.ts";
import {
  activate,
  activateSite,
  decodeRecord,
  deliverAfterActivate,
  drill,
  signedImports,
  execution,
  parties,
  pause,
  publish,
  restore,
  restorePaused,
  inspect,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { Authority, JournalEntry, projectionLimit } from "./journal.ts";
import {
  access,
  agent,
  human as operator,
  reviewer,
  observer,
  runner,
  scope,
} from "./signed-fixture.ts";

test(
  "retained renewals bound grants, Observe and refresh even outside the execution sequence",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const waiting = (yield* site.snapshot).storage;
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: true,
        });
        yield* send(observer, "Observe", live);
        const settled = (yield* site.snapshot).storage;
        yield* site.configure({
          ...site.staffed,
          expiries: site.staffed.expiries.map((entry) =>
            entry.principal === runner ? { ...entry, expires: 60 } : entry,
          ),
        });
        const current = (yield* site.snapshot).control.find(
          ({ key }) => key === scope + "/rules",
        );
        if (!current) return yield* Effect.die("Missing rules");
        const gate: Record<string, unknown> = {};
        const decisions = [];
        for (const [key, value] of Object.entries(waiting)) {
          if (!key.startsWith("handover:execution:")) continue;
          const approval = yield* decodeRecord(value);
          const action = approval.order.instruction._tag;
          const approvedAt = { Import: 5, Pause: 20, Activate: 30, Restore: 0 }[
            action
          ];
          const timed = { ...approval, approvedAt };
          // Retime the supplemental copy of this exact execution too.
          const pin = waiting["migration:current-import"];
          if (
            pin &&
            typeof pin === "object" &&
            "rawOrder" in pin &&
            pin.rawOrder === approval.digest
          )
            gate["migration:current-import"] = { ...pin, execution: timed };
          decisions.push(timed);
          gate[key] = timed;
          gate["handover:approval:" + approval.digest] = timed;
        }
        expect(gate["migration:current-import"]).toBeDefined();
        const imports = decisions.filter(
          (item) => item.order.instruction._tag === "Import",
        );
        const imported = imports[0];
        const executed = imports.map(({ digest }) => digest);
        const pause = decisions.find(
          (item) => item.order.instruction._tag === "Pause",
        );
        if (!imported || !pause)
          return yield* Effect.die("Missing gate decisions");
        const check = Effect.fnUntraced(function* (
          source: Record<string, unknown>,
          changes: Record<string, unknown>,
          status: 200 | 409,
        ) {
          yield* site.loadSnapshot({ ...source, ...gate, ...changes });
          const before = yield* site.snapshot;
          const response = yield* site.readReceipt(operator, active);
          expect(response.status).toBe(status);
          if (status === 409)
            expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* site.snapshot).toEqual(before);
        });
        // A replaced staging can repeat the imported release, but it
        // cannot already have held this operation's newly verified proof.
        const digest = "d".repeat(64);
        const earlier = site.first;
        const later = {
          generation: live.generation,
          current: live.plan.release,
          currentEvidence: live.plan.evidence,
          previous: site.state.current,
          previousEvidence: site.state.currentEvidence,
        };
        // A pre-Pause staging cannot come from a later generation,
        // even if its manifest exactly matches the new applied target.
        for (const [pointer, target, status] of [
          [earlier, site.earlier, 200],
          [
            {
              ...earlier,
              previous: live.plan.release,
              previousEvidence: live.plan.evidence,
            },
            site.earlier,
            409,
          ],
          [later, live, 409],
          [
            { ...earlier, generation: live.generation + 1 },
            { ...site.earlier, generation: live.generation + 1 },
            409,
          ],
        ] as const) {
          const patch = {
            ["handover:execution:" + digest]: {
              ...imported,
              digest,
              approvedAt: 1,
              order: {
                ...imported.order,
                target,
                instruction: {
                  ...imported.order.instruction,
                  original: pointer,
                  expected: pointer,
                },
              },
            },
          };
          const signed = {
            ...patch,
            "migration:executed-imports": signedImports(...executed, digest),
            ["handover:approval:" + digest]:
              patch["handover:execution:" + digest],
          };
          yield* check(waiting, signed, status);
          yield* check(settled, signed, status);
        }
        // A second order for the final generation can be approved
        // earlier, but must remain usable until the lower generation ran.
        const repeated = "c".repeat(64);
        const versions = (expires: number, version: string) => {
          const rows = {
            ["handover:execution:" + digest]: {
              ...imported,
              digest,
              approvedAt: 8,
              order: {
                ...imported.order,
                target: site.earlier,
                instruction: site.importOrder,
              },
            },
            ["handover:execution:" + repeated]: {
              ...imported,
              digest: repeated,
              approvedAt: 1,
              authority: {
                ...imported.authority,
                expires,
                policyVersion: version,
              },
            },
          };
          return {
            ...rows,
            "migration:executed-imports": signedImports(
              ...executed,
              digest,
              repeated,
            ),
            ["handover:approval:" + digest]:
              rows["handover:execution:" + digest],
            ["handover:approval:" + repeated]:
              rows["handover:execution:" + repeated],
          };
        };
        const version = imported.authority.policyVersion;
        yield* check(waiting, versions(9, version), 200);
        yield* check(waiting, versions(8, version), 409);
        // The earlier generation cannot run under the policy that
        // replaced one used to stage the final generation.
        yield* check(waiting, versions(9, "old"), 409);
        const decode = Schema.decodeUnknownEffect(JournalEntry);
        const pending: Record<string, unknown> = {
          applied: site.applied,
          appliedAt: undefined,
          pending: live,
        };
        for (const action of ["admit", "Approve", "Start"]) {
          const key = action + ":" + live.operation;
          const row = yield* decode(waiting[key]);
          pending[key] = {
            ...row,
            authority: {
              ...row.authority,
              policyVersion: current.version,
              expires: 100,
            },
          };
        }
        // The current runner grant ends at 60 even though the recorded
        // access token extends to 100. A renewal can force Start too late.
        for (const policyVersion of [
          imported.authority.policyVersion,
          "intervening",
        ]) {
          for (const approvedAt of [59, 60, 75]) {
            yield* check(
              waiting,
              {
                ...pending,
                ["handover:approval:" + imported.digest]: {
                  ...imported,
                  approvedAt,
                  authority: { ...imported.authority, policyVersion },
                },
              },
              approvedAt < 60 ? 200 : 409,
            );
          }
        }

        const key = "Observe:" + live.operation;
        const observed = yield* decode(settled[key]);
        const authority = {
          ...observed.authority,
          policyVersion: "observing",
          expires: 131,
        };
        for (const refresh of [false, true]) {
          const original = {
            ...observed,
            authority: refresh ? observed.authority : authority,
            input: {
              ...observed.input,
              action: {
                ...observed.input.action,
                observedAt: refresh ? 40 : 100,
              },
            },
          };
          const refreshKey = "refresh:" + live.operation;
          const report = {
            target: live,
            observer,
            healthy: true,
            observedAt: 100,
            authority,
          };
          const renewed = (start: number, end: number) => ({
            appliedAt: 40,
            [key]: original,
            ...(refresh ? { [refreshKey]: report } : {}),
            ["handover:approval:" + imported.digest]: {
              ...imported,
              approvedAt: start,
              authority: { ...imported.authority, policyVersion: "other" },
            },
            ["handover:approval:" + pause.digest]: {
              ...pause,
              approvedAt: end,
              authority: { ...pause.authority, policyVersion: "other" },
            },
          });
          // A report admitted in [100,130] can touch either boundary
          // of another version's lifetime but cannot occur inside it.
          yield* check(settled, renewed(45, 130), 200);
          if (refresh)
            yield* check(
              settled,
              {
                ...renewed(45, 130),
                [refreshKey]: {
                  ...report,
                  authority: { ...authority, executor: runner },
                },
              },
              409,
            );
          yield* check(settled, renewed(100, 1000), 200);
          yield* check(settled, renewed(45, 131), 409);
          yield* check(settled, renewed(99, 1000), 409);
        }
      }),
    ),
  30_000,
);

test.each([false, true])(
  "an acknowledgement must follow every earlier signed observation (refresh %s)",
  (refreshed) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const initial = yield* site.snapshot;
        const activated = yield* decodeRecord(execution(initial, active));
        const first = yield* Clock.currentTimeMillis;
        expect(first - 1).toBeGreaterThan(activated.approvedAt);
        const report = {
          target: live,
          observer,
          observedAt: first,
          healthy: true,
        };
        yield* site.put(scope + "/observation", report);
        yield* send(observer, "Observe", live);

        const { target, post, rules } = yield* access(
          host,
          keys,
          Generation.make(live.generation),
          Target.fields.operation.make("second"),
        );
        yield* send(agent, "Request", target);
        yield* send(reviewer, "Approve", target);
        yield* send(runner, "Start", target);
        const refresh = refreshed ? yield* Clock.currentTimeMillis : first;
        if (refreshed) {
          expect(refresh).toBeGreaterThan(first);
          yield* site.put(scope + "/observation", {
            ...report,
            observedAt: refresh,
          });
          expect(
            (yield* post(
              observer,
              { target: live, observedAt: refresh },
              scope,
              "3",
              "/_observation",
            )).status,
          ).toBe(200);
        }
        yield* send(runner, "Deliver", target);
        const waiting = (yield* site.snapshot).storage;
        const second = yield* Schema.decodeEffect(Target)({
          ...target,
          generation: target.generation + 1,
        });
        yield* site.put(scope + "/observation", {
          ...report,
          target: second,
          observedAt: yield* Clock.currentTimeMillis,
        });
        yield* send(observer, "Observe", second);
        const settled = (yield* site.snapshot).storage;
        for (const storage of [waiting, settled]) {
          yield* inspect(
            site,
            active,
            { ...storage, appliedAt: refresh - 1 },
            409,
          );
          yield* inspect(site, active, { ...storage, appliedAt: refresh }, 200);
          yield* inspect(site, active, storage, 200);
        }
        if (refreshed) {
          // A replacement can keep the Access tokens valid while the
          // runner's grant expires between Start and dispatch.
          yield* site.configure({
            ...rules,
            expiries: rules.expiries.map((entry) =>
              entry.principal === runner
                ? { ...entry, expires: refresh }
                : entry,
            ),
          });
          const current = (yield* site.snapshot).control.find(
            ({ key }) => key === scope + "/rules",
          );
          if (!current) return yield* Effect.die("Missing rules");
          const patch: Record<string, unknown> = {};
          for (const action of ["admit", "Approve", "Start"]) {
            const key = action + ":" + target.operation;
            const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
              waiting[key],
            );
            patch[key] = {
              ...row,
              authority: { ...row.authority, policyVersion: current.version },
            };
          }
          const refreshKey = "refresh:" + live.operation;
          const saved = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ authority: Authority }),
          )(waiting[refreshKey]);
          patch[refreshKey] = {
            ...report,
            observedAt: refresh,
            authority: { ...saved.authority, policyVersion: current.version },
          };
          const before = {
            ...waiting,
            ...patch,
            applied: live,
            appliedAt: initial.storage["appliedAt"],
          };
          yield* inspect(site, active, before, 200);
          yield* inspect(site, active, { ...before, pending: second }, 409);
          yield* inspect(site, active, { ...waiting, ...patch }, 409);
          const key = "Observe:" + second.operation;
          const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
            settled[key],
          );
          yield* inspect(
            site,
            active,
            {
              ...settled,
              ...patch,
              [key]: {
                ...row,
                authority: { ...row.authority, policyVersion: current.version },
              },
            },
            409,
          );
          yield* inspect(site, active, settled, 200);
        }
        // After another delivery, appliedAt alone can no longer reveal
        // a reversal between two superseded observations.
        const { target: third } = yield* access(
          host,
          keys,
          Generation.make(second.generation),
          Target.fields.operation.make("third"),
        );
        yield* send(agent, "Request", third);
        yield* send(reviewer, "Approve", third);
        yield* send(runner, "Start", third);
        yield* send(runner, "Deliver", third);
        const { storage } = yield* site.snapshot;
        const key = "Observe:" + second.operation;
        const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage[key],
        );
        const { input } = row;
        const reversed = {
          ...row,
          input: {
            ...input,
            action: { ...input.action, observedAt: refresh - 1 },
          },
        };
        yield* inspect(site, active, { ...storage, [key]: reversed }, 409);
        yield* inspect(site, active, storage, 200);
      }),
    ),
  30_000,
);

test(
  "a rollback uses evidence older than both stagings and its failed observation bounds the next acknowledgement",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const { active, send } = yield* activateSite(site, host);
        const recover = Effect.fnUntraced(function* (
          operation: string,
          generation: number,
          { plan }: typeof Target.Type,
        ) {
          if (!plan.evidence)
            return yield* Effect.die("Missing imported evidence");
          const reserved = yield* Schema.decodeEffect(Target)({
            scope,
            operation,
            generation,
            plan: { ...plan, id: plan.evidence },
          });
          yield* send(operator, "Rollback", reserved);
          yield* send(operator, "Deliver", reserved);
          return yield* Schema.decodeEffect(Target)({
            ...reserved,
            generation: generation + 1,
          });
        });
        const first = yield* recover(
          "return",
          site.state.generation,
          site.earlier,
        );
        const observedAt = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/observation", {
          observer,
          target: first,
          healthy: false,
          observedAt,
        });
        yield* send(observer, "Observe", first);
        yield* recover("retry", first.generation, site.applied);
        const { storage } = yield* site.snapshot;
        yield* inspect(
          site,
          active,
          { ...storage, appliedAt: observedAt - 1 },
          409,
        );
        const key = "admit:" + first.operation;
        const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage[key],
        );
        const { action } = row.input;
        if (action._tag !== "Rollback")
          return yield* Effect.die("Missing rollback");
        yield* inspect(
          site,
          active,
          {
            ...storage,
            ["recovery:resume-rollback:" + first.operation]: {
              target: first,
              original: "user:someone-else",
              operator: "user:replacement",
              recordedAt: observedAt,
              authority: row.authority,
            },
          },
          409,
        );
        const proof = { ...action.proof, generation: site.first.generation };
        const changed = {
          ...row,
          input: { ...row.input, action: { ...action, proof } },
        };
        yield* inspect(site, active, { ...storage, [key]: changed }, 409);
        yield* inspect(site, active, storage, 200);
      }),
    ),
  30_000,
);

test(
  "a signed cancellation needs an active writer even when Restore follows Pause",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* publish(site, host);
        const { applied, state, candidate } = site;
        const at = (epoch: number, writer: string) => ({
          epoch,
          writer,
          pointer: state,
        });
        yield* site.run(
          { ...site.importOrder, original: state, expected: state },
          at(1, "pilot"),
          parties,
          applied,
        );
        const pausePin = yield* site.run(
          pause,
          at(2, "paused"),
          parties,
          applied,
        );
        const paused = (yield* site.snapshot).storage;
        const active = yield* site.run(
          activate,
          at(3, "coordinator"),
          parties,
          applied,
        );
        for (const [actor, action] of [
          [agent, "Request"],
          [operator, "Cancel"],
        ] as const) {
          expect(
            (yield* candidate.post(
              actor,
              { action, target: candidate.target },
              scope,
              "3",
            )).status,
          ).toBe(200);
        }
        yield* site.pinReceipt(activate, applied);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        const decisions = Object.fromEntries(
          Object.entries(storage).filter(([key]) =>
            /^(count$|order:|admit:|Cancel:)/.test(key),
          ),
        );
        expect(decisions["count"]).toBe(2);
        yield* inspect(
          site,
          active,
          {
            ...storage,
            count: 1,
            "order:1": storage["order:2"],
            "order:2": undefined,
          },
          409,
        );
        for (const patch of [
          { count: 0, "order:1": undefined },
          { count: 0, "order:1": undefined, "order:2": undefined },
          { count: Number.MAX_SAFE_INTEGER },
          { "order:12345": storage["order:2"] },
          { "recovery:hold": {} },
        ])
          yield* inspect(site, active, { ...storage, ...patch }, 409);
        yield* inspect(site, active, storage, 200);

        // Graft only the accepted rows and index into each real snapshot.
        yield* site.pinReceipt(pause, applied);
        yield* inspect(site, pausePin, { ...paused, ...decisions }, 409);
        yield* inspect(site, pausePin, paused, 200);
        const restored = yield* site.run(
          restorePaused,
          at(3, "pilot"),
          parties,
          applied,
        );
        yield* site.pinReceipt(restorePaused, applied);
        expect((yield* site.readReceipt(operator, restored)).status).toBe(200);
        yield* inspect(
          site,
          restored,
          { ...(yield* site.snapshot).storage, ...decisions },
          409,
        );
      }),
    ),
  30_000,
);

test(
  "the latest Cancel retains signed admission and its own Admin window through Restore",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, send } = yield* activateSite(site, host);
        yield* send(agent, "Request");
        yield* send(reviewer, "Approve");
        // The requester can lose access before an Admin cancels.
        yield* site.configure({ ...site.staffed, revoked: [agent] });
        yield* send(operator, "Cancel");
        const restored = yield* site.run(
          restore,
          { epoch: 4, writer: "pilot", pointer: site.state },
          parties,
          site.applied,
        );
        yield* site.pinReceipt(restore, site.applied);
        yield* host.restart;
        const before = yield* site.snapshot;
        const { storage } = before;
        const activation = yield* decodeRecord(execution(before, active));
        const op = site.candidate.target.operation;
        const cancel = "Cancel:" + op;
        const request = "admit:" + op;
        const decode = Schema.decodeUnknownEffect(JournalEntry);
        const cancelled = yield* decode(storage[cancel]);
        const admitted = yield* decode(storage[request]);
        const refused = (patch: Record<string, unknown>) =>
          inspect(site, restored, { ...storage, ...patch }, 409);
        yield* inspect(site, restored, storage, 200);
        yield* refused({ count: 2, "order:2": cancel, "order:3": undefined });
        yield* refused({ "order:1": "Approve:" + op, "order:2": request });
        for (const key of [request, "Approve:" + op, cancel]) {
          const row = yield* decode(storage[key]);
          yield* refused({
            [key]: {
              ...row,
              authority: { ...row.authority, expires: activation.approvedAt },
            },
          });
        }
        yield* refused({ [request]: undefined });
        yield* refused({ [cancel]: { ...cancelled, authority: undefined } });
        for (const actor of [agent, reviewer]) {
          yield* refused({
            [cancel]: { ...cancelled, input: { ...cancelled.input, actor } },
          });
        }
        if (admitted.input.action._tag !== "Request")
          return yield* Effect.die("Missing reservation");
        yield* refused({
          [request]: {
            ...admitted,
            input: {
              ...admitted.input,
              action: {
                _tag: "Rollback",
                artifactVerified: true,
                proof: admitted.input.action.proof,
              },
            },
          },
        });
        yield* site.configure(site.staffed);
        yield* inspect(site, restored, storage, 200);
        yield* refused({
          [cancel]: {
            ...cancelled,
            input: { ...cancelled.input, actor: reviewer },
          },
        });
      }),
    ),
  30_000,
);

test(
  "Activate and Restore refuse an acknowledged operation reserved by an earlier Import",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const first = yield* site.importPilot;
        const { active, live, send } = yield* deliverAfterActivate(site, host);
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
        const restored = yield* site.stage(restore, parties, live);
        expect((yield* site.approve(restored)).status).toBe(200);
        expect((yield* site.submit(operator, restored)).status).toBe(200);
        const snapshot = yield* site.snapshot;
        const earlier = yield* decodeRecord(execution(snapshot, first));
        const reused = {
          ...earlier,
          order: {
            ...earlier.order,
            target: { ...earlier.order.target, operation: live.operation },
          },
        };
        for (const [instruction, pin, target] of [
          [activate, active, site.applied],
          [restore, restored, live],
        ] as const) {
          yield* site.pinReceipt(instruction, target);
          yield* inspect(site, pin, snapshot.storage, 200);
          yield* inspect(
            site,
            pin,
            {
              ...snapshot.storage,
              ["handover:execution:" + first]: reused,
              ["handover:approval:" + first]: reused,
            },
            409,
          );
        }
      }),
    ),
  30_000,
);

test(
  "an archived promotion cannot lose positions before a rollback and cancellation",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { generation, current, currentEvidence } = site.state;
        if (!currentEvidence)
          return yield* Effect.die("Missing imported evidence");
        const initial = yield* Schema.decodeEffect(State)({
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
        const observe = Effect.fnUntraced(function* (
          target: typeof Target.Type,
        ) {
          yield* site.put(scope + "/observation", {
            observer,
            target,
            healthy: true,
            observedAt: yield* Clock.currentTimeMillis,
          });
          yield* send(observer, "Observe", target);
        });
        yield* observe(live);
        const rollback = yield* Schema.decodeEffect(Target)({
          ...site.applied,
          operation: "recover",
          generation: live.generation,
          plan: { ...site.applied.plan, id: currentEvidence },
        });
        yield* send(operator, "Rollback", rollback);
        yield* send(operator, "Deliver", rollback);
        const restored = yield* Schema.decodeEffect(Target)({
          ...rollback,
          generation: live.generation + 1,
        });
        yield* observe(restored);
        const { target } = yield* access(
          host,
          keys,
          Generation.make(restored.generation),
          Target.fields.operation.make("other"),
        );
        yield* send(operator, "Request", target);
        yield* send(operator, "Cancel", target);
        const { storage } = yield* site.snapshot;
        expect(storage["count"]).toBe(8);
        const shifted: Record<string, unknown> = {
          ...storage,
          count: 6,
          "order:7": undefined,
          "order:8": undefined,
        };
        for (let i = 2; i <= 6; i++)
          shifted["order:" + i] = storage["order:" + (i + 2)];
        yield* inspect(site, active, shifted, 409);
        yield* inspect(
          site,
          active,
          {
            ...shifted,
            ["Approve:" + live.operation]: undefined,
            ["Start:" + live.operation]: undefined,
          },
          409,
        );
        const key = "admit:" + rollback.operation;
        const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage[key],
        );
        yield* inspect(
          site,
          active,
          { ...storage, [key]: { ...row, authority: undefined } },
          409,
        );
        yield* inspect(site, active, storage, 200);
      }),
    ),
  30_000,
);

test(
  "inspection walks more than one page and rejects duplicated cancelled operations",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, send } = yield* activateSite(site, host);
        yield* send(operator, "Request");
        yield* send(operator, "Cancel");
        const storage: Record<string, unknown> = {
          ...(yield* site.snapshot).storage,
        };
        // Repeat the same signed facts for distinct disposable operation IDs.
        const actions = ["admit:", "Cancel:"];
        const rows = yield* Effect.forEach(actions, (prefix) =>
          Schema.decodeUnknownEffect(JournalEntry)(
            storage[prefix + site.candidate.target.operation],
          ),
        );
        let count = 2;
        for (let i = 1; i <= projectionLimit; i++) {
          const operation = "op-" + i;
          for (const [index, row] of rows.entries()) {
            const key = actions[index] + operation;
            storage[key] = {
              ...row,
              input: { ...row.input, operation },
              receipt: { ...row.receipt, operation },
            };
            storage["order:" + ++count] = key;
          }
          if (count === projectionLimit * 2)
            yield* inspect(site, active, { ...storage, count }, 200);
        }
        storage["count"] = count;
        yield* inspect(site, active, storage, 200);
        yield* inspect(
          site,
          active,
          {
            ...storage,
            "order:1": storage["order:3"],
            "order:2": storage["order:4"],
          },
          409,
        );
        yield* inspect(
          site,
          active,
          { ...storage, "order:999": storage["order:1"] },
          409,
        );
      }),
    ),
  30_000,
);

test(
  "a superseded cancellation after settlement still requires unexpired authority",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const observedAt = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          healthy: true,
          observedAt,
        });
        yield* send(observer, "Observe", live);
        // A later policy can only be used after the preceding
        // policy's last retained refresh.
        const refreshedAt = yield* Clock.currentTimeMillis;
        expect(refreshedAt).toBeGreaterThan(observedAt);
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          healthy: true,
          observedAt: refreshedAt,
        });
        expect(
          (yield* site.candidate.post(
            observer,
            { target: live, observedAt: refreshedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        const { target } = yield* access(
          host,
          keys,
          Generation.make(live.generation),
          Target.fields.operation.make("early"),
        );
        yield* send(operator, "Request", target);
        yield* send(operator, "Cancel", target);
        const successor = {
          ...target,
          operation: Target.fields.operation.make("later"),
        };
        yield* send(operator, "Request", successor);
        for (const cancelled of [false, true]) {
          if (cancelled) yield* send(operator, "Cancel", successor);
          const { storage } = yield* site.snapshot;
          for (const key of ["admit:early", "Cancel:early"]) {
            const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
              storage[key],
            );
            yield* inspect(
              site,
              active,
              {
                ...storage,
                [key]: {
                  ...row,
                  authority: { ...row.authority, expires: refreshedAt },
                },
              },
              409,
            );
          }
          yield* inspect(site, active, storage, 200);
        }
      }),
    ),
  30000,
);
