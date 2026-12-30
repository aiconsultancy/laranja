import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { Generation } from "../../src/release/index.ts";
import {
  activate,
  activateSite,
  covered,
  requester,
  restore,
  pause,
  publish,
  parties,
  restorePaused,
  decodeRecord,
  drill,
  signedImports,
  execution,
  reopening,
  unsignedImport,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { pointerKey, manifestKey } from "./desired.ts";
import { identities } from "./identity-fixture.ts";
import { JournalEntry } from "./journal.ts";
import { activeCandidateKey } from "./proof.ts";
import { withRuntime } from "./runtime.ts";
import { json, selected, success } from "./selected-fixture.ts";
import {
  access,
  human as operator,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";

const executionKeys = (rows: Record<string, unknown>) =>
  Object.keys(rows).filter((key) => key.startsWith("handover:execution:"));

test(
  "fresh requests leave orphaned executions and pilot-owned storage unseeded",
  () =>
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            const client = yield* access(host, keys);
            const pilot = yield* host.bucket;
            const inspect = Effect.gen(function* () {
              const response = yield* host.request(
                scope,
                new Request("https://coordinator.test/"),
              );
              return yield* Effect.promise<unknown>(() => response.json());
            });
            const load = Effect.fnUntraced(function* (
              rows: Record<string, unknown>,
            ) {
              const response = yield* host.request(
                scope,
                new Request("https://coordinator.test/fixture-snapshot", {
                  method: "PUT",
                  body: yield* Schema.encodeEffect(
                    Schema.fromJsonString(Schema.Unknown),
                  )(rows),
                }),
              );
              expect(response.status).toBe(200);
            });
            const orphan = { ["handover:execution:" + "a".repeat(64)]: {} };
            yield* load(orphan);
            expect(yield* client.status(operator, "Request")).toBe(409);
            expect(yield* inspect).toEqual(orphan);
            yield* load({});
            yield* Effect.promise(() => pilot.put("release", "pilot"));
            expect(yield* client.status(operator, "Request")).toBe(409);
            expect(yield* inspect).toEqual({});
            yield* Effect.promise(() => pilot.delete("release"));
            yield* client.put(scope + "/approval-fault", "publish-pilot");
            expect(yield* client.status(operator, "Request")).toBe(409);
            expect(
              yield* Effect.promise(() => pilot.head("release")),
            ).not.toBeNull();
            expect(yield* inspect).toEqual({});
            yield* host.restart;
            expect(yield* inspect).toEqual({});
            const store = yield* host.bucket;
            yield* Effect.promise(() => store.delete("release"));
            const candidate = yield* selected(host, keys, scope, []);
            const preflight = {
              kind: "runner",
              id: "a".repeat(32),
              origin: "https://example.test",
            };
            expect(
              (yield* client.post(
                operator,
                preflight,
                scope,
                undefined,
                "/_platform",
              )).status,
            ).toBe(409);
            expect(yield* inspect).toEqual({});
            const view = Effect.gen(function* () {
              const response = yield* client.post(
                operator,
                {},
                scope,
                undefined,
                "/_environment",
              );
              return yield* Schema.decodeUnknownEffect(EnvironmentView)(
                yield* success(response),
              );
            });
            const offered = (yield* view).actions;
            expect(offered.map(({ action }) => action)).toEqual(["Request"]);
            yield* Effect.promise(() => store.put("release", "pilot"));
            expect((yield* view).actions).toEqual([]);
            const stale = yield* client.post(
              operator,
              offered[0],
              scope,
              undefined,
              "/_environment",
            );
            expect(stale.status).toBe(409);
            expect(yield* Effect.promise(() => stale.text())).toBe("");
            expect(yield* inspect).toEqual({});
            yield* Effect.promise(() => store.delete("release"));
            const approval = { ["handover:approval:" + "b".repeat(64)]: {} };
            yield* load(approval);
            const blocked = yield* view;
            expect(blocked.actions).toEqual([]);
            expect(blocked.blockers.join(" ")).toContain(
              "storage is not empty",
            );
            expect((yield* candidate.run(operator, "Request")).status).toBe(
              409,
            );
            expect(yield* inspect).toEqual(approval);
            yield* load({});
            const first = yield* success(
              yield* candidate.run(operator, "Request"),
            );
            expect(first).toMatchObject({ result: "reserved" });
            const reserved = yield* inspect;
            yield* host.restart;
            expect(
              yield* success(yield* candidate.run(operator, "Request")),
            ).toEqual(first);
            expect(yield* inspect).toEqual(reserved);
          }),
        keys.jwks,
        undefined,
        "approval",
      );
    }).pipe(Effect.runPromise),
  30000,
);

test.each(["missing proof", "stale generation"])(
  "a rejected first Request leaves an empty journal eligible for Import (%s)",
  (fault) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const exportRows = yield* withRuntime(
          (fresh) =>
            Effect.gen(function* () {
              const client = yield* access(
                fresh,
                keys,
                Generation.make(fault === "missing proof" ? 0 : 1),
              );
              if (fault === "missing proof") {
                const control = yield* fresh.control;
                yield* Effect.promise(() =>
                  control.delete(activeCandidateKey(scope)),
                );
              }
              const inspect = Effect.gen(function* () {
                const result = yield* fresh.request(
                  scope,
                  new Request("https://coordinator.test/"),
                );
                return yield* Schema.decodeUnknownEffect(
                  Schema.Record(Schema.String, Schema.Unknown),
                )(yield* success(result));
              });
              const request = yield* client.run(operator, "Request");
              if (fault === "missing proof") expect(request.status).toBe(409);
              else expect(yield* success(request)).toEqual({ reason: "stale" });
              expect(yield* inspect).toEqual({});
              yield* fresh.restart;
              return yield* inspect;
            }),
          keys.jwks,
          undefined,
          "approval",
        );
        expect(exportRows).toEqual({});
        // Reinstall the exact export under the signed pilot handover binding.
        yield* site.loadSnapshot(exportRows);
        yield* host.restart;
        const pin = yield* site.importPilot;
        expect((yield* site.submit(operator, pin)).status).toBe(200);
      }),
    ),
  30_000,
);

test.each([false, true])(
  "the source and replaced Import reserve both operations after restart (legacy %s)",
  (legacy) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const { storage } = yield* site.snapshot;
        if (legacy) yield* site.loadSnapshot(unsignedImport(storage, pin));
        const { send, active } = yield* activateSite(site, host);
        yield* host.restart;
        const { post, target } = site.candidate;
        const { plan } = site.earlier;
        if (!plan.evidence)
          return yield* Effect.die("Missing imported evidence");
        const previous = { ...plan, id: plan.evidence };
        for (const { operation } of [site.applied, site.earlier]) {
          for (const [action, proposal] of [
            ["Request", target.plan],
            ["Rollback", previous],
          ] as const) {
            const before = yield* site.snapshot;
            const response = yield* post(
              operator,
              { action, target: { ...target, operation, plan: proposal } },
              scope,
              "3",
            );
            expect(response.status).toBe(409);
            expect(yield* Effect.promise(() => response.text())).toBe("");
            expect(yield* site.snapshot).toEqual(before);
          }
        }
        if (legacy) {
          const saved = yield* site.snapshot;
          const key = "migration:legacy-source";
          expect(saved.storage[key]).toEqual(storage["migration:source"]);
          expect(execution(saved, pin)).toBeUndefined();
          yield* site.loadSnapshot({ ...saved.storage, [key]: {} });
          expect(
            (yield* post(operator, { action: "Request", target }, scope, "3"))
              .status,
          ).toBe(409);
          expect((yield* site.readReceipt(operator, active)).status).toBe(409);
          yield* site.loadSnapshot(saved.storage);
        }
        yield* send(operator, "Request");
        yield* send(reviewer, "Approve");
        yield* send(runner, "Start");
        if (!legacy) {
          const started = (yield* site.snapshot).storage;
          const damaged = { ...started };
          delete damaged["migration:executed-imports"];
          for (const key of Object.keys(damaged))
            if (key.startsWith("handover:execution:")) delete damaged[key];
          yield* site.loadSnapshot(damaged);
          const before = yield* site.snapshot;
          expect(
            (yield* post(runner, { action: "Deliver", target }, scope, "3"))
              .status,
          ).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
          yield* site.loadSnapshot(started);
          // A lost reply after a real switch needs only an acknowledgement.
          yield* site.put(scope + "/approval-fault", "replace-after-provider");
          const deliver = post(
            runner,
            { action: "Deliver", target },
            scope,
            "3",
          );
          expect((yield* deliver).status).toBe(403);
          const landed = yield* site.snapshot;
          expect(landed.storage["pending"]).toBeDefined();
          yield* site.loadSnapshot({
            ...landed.storage,
            "migration:executed-imports": undefined,
          });
          expect((yield* deliver).status).toBe(200);
          const acknowledged = yield* site.snapshot;
          expect(acknowledged.storage["pending"]).toBeUndefined();
          expect(acknowledged.storage["applied"]).toEqual(
            landed.storage["pending"],
          );
          expect(acknowledged.store).toEqual(landed.store);
          expect(acknowledged.provider).toEqual(landed.provider);
        } else yield* send(runner, "Deliver");
        expect((yield* site.snapshot).provider).toMatchObject({
          attempts: 3,
          switches: 3,
        });
        if (legacy) {
          const earlier = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
            storage["migration:source"],
          );
          yield* site.loadSnapshot({
            ...(yield* site.snapshot).storage,
            "migration:legacy-source": {
              ...earlier,
              target: { ...site.earlier, operation: target.operation },
            },
          });
          expect((yield* site.readReceipt(operator, active)).status).toBe(409);
        }
      }),
    ),
  30000,
);

test.each([false, true])(
  "rollback skips the imported name and dispatches once (prior journal claim %s)",
  (claimed) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const evidence = site.earlier.plan.evidence;
        if (!evidence) return yield* Effect.die("Missing retained evidence");
        const base =
          (claimed ? "release-2-" : "release-0-") + evidence.slice(0, 32);
        const operation = Target.fields.operation.make(
          claimed ? base + "-1" : base,
        );
        const applied = { ...site.applied, operation };
        const { send } = yield* activateSite({ ...site, applied }, host);
        if (claimed) {
          const prior = {
            ...site.candidate.target,
            operation: Target.fields.operation.make(base),
          };
          yield* send(operator, "Request", prior);
          yield* send(operator, "Cancel", prior);
        }
        const hosted = {
          ...site.staffed,
          policy: {
            ...site.staffed.policy,
            changeScope: { organizationId: "example", projectId: "app" },
          },
        };
        yield* site.configure(hosted);
        const { post } = site.candidate;
        const act = (body: unknown) =>
          post(operator, body, scope, "3", "/_environment");
        const response = yield* act({});
        expect(response.status).toBe(200);
        const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
          yield* Effect.promise<unknown>(() => response.json()),
        );
        const rollback = view.actions.find(
          ({ action }) => action === "Rollback",
        );
        if (!rollback) return yield* Effect.die("No rollback offered");
        expect(String(rollback.operation)).toBe(base + (claimed ? "-2" : "-1"));
        const noWriter = Effect.fnUntraced(function* (epoch: string) {
          const unavailable = yield* Schema.decodeUnknownEffect(
            EnvironmentView,
          )(
            yield* success(
              yield* post(operator, {}, scope, epoch, "/_environment"),
            ),
          );
          expect(unavailable.actions).toEqual([]);
          expect(unavailable.current).toEqual(view.current);
          expect(unavailable.history).toEqual(view.history);
          expect(unavailable.blockers.join(" ")).toContain("writer");
        });
        yield* noWriter("2");
        const bucket = yield* host.bucket;
        const marker = yield* site.readRelease;
        for (const key of [pointerKey(scope), manifestKey(applied)]) {
          const original = yield* Effect.promise(() => bucket.get(key));
          if (!original) return yield* Effect.die("Missing applied state");
          const bytes = yield* Effect.promise(() => original.arrayBuffer());
          yield* Effect.promise(() => bucket.delete(key));
          const drift = yield* Schema.decodeUnknownEffect(EnvironmentView)(
            yield* success(yield* act({})),
          );
          expect(drift.actions).toEqual([]);
          expect(drift.history).toEqual(view.history);
          expect((yield* act(rollback)).status).toBe(409);
          yield* Effect.promise(() => bucket.put(key, bytes));
        }
        yield* Effect.promise(() => bucket.delete("release"));
        yield* noWriter("3");
        yield* Effect.promise(() => bucket.put("release", marker.text));
        // Even a deterministic fallback is a different operation. A
        // conflicting nomination there must withdraw the earlier offer.
        const conflict = hosted.delegations.map((entry) => ({
          ...entry,
          operation: rollback.operation,
        }));
        yield* site.configure({
          ...hosted,
          delegations: [...conflict, ...conflict],
        });
        expect((yield* act(rollback)).status).toBe(409);
        yield* site.configure(hosted);
        const before = yield* site.snapshot;
        if (claimed) {
          // The base is journalled and -1 belongs to the pilot. Fill
          // the other 62 probes. Suffix 64 is free but out of budget.
          const occupied = { ...before.storage };
          for (let i = 2; i <= 63; i++)
            occupied["admit:" + base + "-" + i] = {};
          for (const rows of [
            occupied,
            { ...before.storage, "handover:execution:broken": {} },
          ]) {
            yield* site.loadSnapshot(rows);
            const exhausted = yield* act({});
            const blocked = yield* Schema.decodeUnknownEffect(EnvironmentView)(
              yield* Effect.promise<unknown>(() => exhausted.json()),
            );
            expect(blocked.actions).toEqual([]);
            expect(blocked.blockers.join(" ")).toContain(
              rows === occupied ? "labels" : "staging",
            );
          }
          yield* site.loadSnapshot(before.storage);
        }
        expect((yield* act({ ...rollback, operation })).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* host.restart;
        expect((yield* act(rollback)).status).toBe(200);
        const target = yield* Schema.decodeEffect(Target)({
          scope,
          generation: rollback.generation,
          operation: rollback.operation,
          plan: { ...site.earlier.plan, id: evidence },
        });
        const waiting = (yield* site.snapshot).storage;
        const key = "admit:" + rollback.operation;
        const roll = yield* Schema.decodeUnknownEffect(JournalEntry)(
          waiting[key],
        );
        expect<string>(roll.input.actor).toBe(operator);
        yield* site.loadSnapshot({
          ...waiting,
          [key]: { ...roll, input: { ...roll.input, actor: requester } },
        });
        yield* host.restart;
        const changed = yield* site.snapshot;
        const stale = yield* Schema.decodeUnknownEffect(EnvironmentView)(
          yield* success(yield* act({})),
        );
        expect(stale.actions.some((row) => row.action === "Deliver")).toBe(
          false,
        );
        expect(
          (yield* post(operator, { action: "Deliver", target }, scope, "3"))
            .status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(changed);
        yield* site.loadSnapshot(waiting);
        yield* send(operator, "Deliver", target);
        yield* send(operator, "Deliver", target);
        expect((yield* site.snapshot).provider).toMatchObject({
          attempts: 3,
          switches: 3,
        });
      }),
    ),
  30000,
);

test(
  "legacy sources still reserve a label and incomplete histories block admission",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        yield* activateSite(site, host);
        const snapshot = yield* site.snapshot;
        const staged = yield* decodeRecord(execution(snapshot, pin));
        const { target, post } = site.candidate;
        const request = (operation = target.operation) =>
          post(
            operator,
            { action: "Request", target: { ...target, operation } },
            scope,
            "3",
          );
        const rows: Record<string, unknown> = {};
        for (const [key, value] of Object.entries(snapshot.storage)) {
          if (!key.startsWith("handover:execution:")) rows[key] = value;
        }
        delete rows["migration:executed-imports"];
        // A surviving comparison proves this is a damaged signed history.
        const damaged = { ...rows };
        expect(damaged["migration:current-import"]).toBeDefined();
        yield* site.loadSnapshot(damaged);
        const incomplete = yield* site.snapshot;
        expect((yield* request()).status).toBe(409);
        expect((yield* request(site.earlier.operation)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(incomplete);
        delete rows["migration:current-import"];
        // Legacy switches still reserve labels. Unused approvals do not.
        const unused = "f".repeat(64);
        rows["handover:approval:" + unused] = {
          ...staged,
          digest: unused,
          order: {
            ...staged.order,
            target: { ...staged.order.target, operation: target.operation },
          },
        };
        // A legacy acknowledgement is another copy of the imported
        // target. A disagreement must never free either label.
        yield* site.loadSnapshot({
          ...rows,
          applied: { ...site.applied, operation: target.operation },
        });
        expect((yield* request()).status).toBe(409);
        yield* site.loadSnapshot(rows);
        expect((yield* request(site.applied.operation)).status).toBe(409);
        expect((yield* request()).status).toBe(200);

        // Earlier executions without a matching final Import are a
        // partial history, unlike a legacy source without any executions.
        const key = "handover:execution:" + pin;
        yield* site.loadSnapshot({ ...rows, [key]: staged });
        expect((yield* request()).status).toBe(409);
        // A superseded label needs corroboration from its approval.
        yield* site.loadSnapshot({
          ...snapshot.storage,
          ["handover:approval:" + pin]: undefined,
          [key]: {
            ...staged,
            order: {
              ...staged.order,
              target: { ...staged.order.target, operation: "substituted" },
            },
          },
        });
        const untouched = yield* site.snapshot;
        expect((yield* request(site.earlier.operation)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(untouched);
        for (const invalid of [
          {},
          { ...staged, digest: "0".repeat(64) },
          {
            ...staged,
            order: {
              ...staged.order,
              target: { ...staged.order.target, scope: "other/app/prod" },
            },
          },
        ]) {
          yield* site.loadSnapshot({ ...snapshot.storage, [key]: invalid });
          const before = yield* site.snapshot;
          expect((yield* request()).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot(damaged);
        yield* site.run(
          restore,
          { epoch: 4, writer: "pilot", pointer: site.state },
          parties,
          site.applied,
        );
        expect((yield* site.readRelease).text).toBe(
          (yield* json(site.state)) + "\n",
        );
      }),
    ),
  30_000,
);

test(
  "Pause reserves all three transition slots before fencing, and Activate checks again",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const stop = yield* site.stage(pause);
        expect((yield* site.approve(stop)).status).toBe(200);
        const before = yield* site.snapshot;
        const staged = yield* decodeRecord(execution(before, pin));
        const imported = [pin];
        const full = { ...before.storage };
        for (let i = 0; i < 60; i++) {
          const digest = i.toString(16).padStart(64, "0");
          imported.push(digest);
          full["handover:approval:" + digest] = { ...staged, digest };
          full["handover:execution:" + digest] = { ...staged, digest };
        }
        const digest = "f".repeat(64);
        full["migration:executed-imports"] = signedImports(...imported);
        const extra = "handover:execution:" + digest;
        const overflow = {
          [extra]: { ...staged, digest },
          ["handover:approval:" + digest]: { ...staged, digest },
          "migration:executed-imports": signedImports(...imported, digest),
        };
        const refuse = Effect.fnUntraced(function* (
          order: string,
          storage: Record<string, unknown>,
        ) {
          yield* site.loadSnapshot(storage);
          const start = yield* site.snapshot;
          expect((yield* site.submit(operator, order)).status).toBe(409);
          expect(yield* site.snapshot).toEqual(start);
        });
        const reservations = [
          "migration:reservations",
          "migration:reservations:stale",
        ];
        for (const key of [
          ...reservations,
          "order:1",
          "admit:orphan",
          "Approve:orphan",
          "Start:orphan",
          "Observe:orphan",
          "Cancel:orphan",
          "original",
          "count",
          "applied",
          "pending",
          "dispatch",
          "appliedAt",
        ]) {
          yield* refuse(stop, { ...before.storage, [key]: {} });
          expect((yield* site.readRelease).text).toBe(site.bytes);
        }
        yield* refuse(stop, { ...full, ...overflow });
        yield* refuse(stop, { ...before.storage, [extra]: {} });
        yield* refuse(stop, {
          ...before.storage,
          "handover:receipt:extra": {},
        });
        expect((yield* site.readRelease).text).toBe(site.bytes);
        yield* site.loadSnapshot(full);
        expect((yield* site.submit(operator, stop)).status).toBe(200);
        const start = yield* site.stage(activate);
        expect((yield* site.approve(start)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        for (const key of reservations)
          yield* refuse(start, { ...storage, [key]: {} });
        yield* refuse(start, { ...storage, ...overflow });
        yield* refuse(start, { ...storage, [extra]: {} });
        yield* refuse(start, { ...storage, "handover:receipt:extra": {} });
        yield* site.loadSnapshot(storage);
        expect((yield* site.submit(operator, start)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "Activate needs one matching Pause execution while independent Restore remains available",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        const stop = yield* site.run(pause, site.paused);
        const start = yield* site.stage(activate);
        expect((yield* site.approve(start)).status).toBe(200);
        const saved = yield* site.snapshot;
        const key = "handover:execution:" + stop;
        const decision = yield* decodeRecord(execution(saved, stop));
        const digest = "f".repeat(64);
        const missing = { [key]: undefined };
        const initial = yield* decodeRecord(execution(saved, imported));
        const expired = {
          ...decision,
          approvedAt: initial.approvedAt - 2,
          authority: { ...decision.authority, expires: initial.approvedAt },
        };
        for (const patch of [
          missing,
          { [key]: expired, ["handover:approval:" + stop]: expired },
          {
            ["handover:execution:" + imported]: {
              ...initial,
              approvedAt: initial.authority.expires,
            },
          },
          {
            ["handover:approval:" + imported]: {
              ...initial,
              approvedAt: initial.approvedAt - 1,
            },
          },
          { "order:1": "admit:stale" },
          { ["handover:execution:" + digest]: { ...decision, digest } },
          {
            [key]: {
              ...decision,
              order: { ...decision.order, instruction: { ...pause, epoch: 2 } },
            },
          },
          { [key]: { ...decision, approvedAt: decision.authority.expires } },
        ]) {
          yield* site.loadSnapshot({ ...saved.storage, ...patch });
          yield* host.restart;
          const before = yield* site.snapshot;
          const refused = yield* site.submit(operator, start);
          expect(refused.status).toBe(409);
          expect(yield* Effect.promise(() => refused.text())).toBe("");
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot({ ...saved.storage, ...missing });
        // An independent Restore is still allowed to return to the pilot.
        // It cannot reconstruct missing Pause evidence.
        const restored = yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        expect((yield* site.readRelease).text).toBe(site.bytes + "\n");
        expect(execution(yield* site.snapshot, stop)).toBeUndefined();
        yield* site.pinReceipt(restorePaused);
        const unproved = yield* site.readReceipt(operator, restored);
        expect(unproved.status).toBe(409);
        expect(yield* Effect.promise(() => unproved.text())).toBe("");
      }),
    ),
  30_000,
);

test(
  "a legacy Import can still activate after a signed Pause",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const prior = yield* site.snapshot;
        yield* site.loadSnapshot(unsignedImport(prior.storage, pin));
        yield* site.run(pause, site.paused);
        yield* host.restart;
        const activated = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: site.first,
        });
        yield* site.pinReceipt(activate);
        const partial = yield* site.readReceipt(operator, activated);
        expect(partial.status).toBe(409);
        expect(
          yield* Effect.promise<unknown>(() => partial.json()),
        ).toMatchObject({
          importExecution: "unverified",
          order: activated,
        });

        // An older active snapshot may also lack an Activate execution.
        // Return control without claiming a proven chain.
        yield* site.loadSnapshot({
          ...(yield* site.snapshot).storage,
          ["handover:execution:" + activated]: undefined,
        });
        const restored = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: site.first,
        });
        expect((yield* site.readRelease).text).toBe(site.bytes + "\n");
        yield* site.pinReceipt(restore);
        const unknown = yield* site.readReceipt(operator, restored);
        expect(unknown.status).toBe(409);
        expect(yield* Effect.promise(() => unknown.text())).toBe("");
      }),
    ),
  30_000,
);

test(
  "after fencing a damaged reservation index permits Restore but an unreadable execution blocks it",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const stop = yield* site.stage(pause);
        expect((yield* site.approve(stop)).status).toBe(200);
        yield* site.put(scope + "/approval-fault", "replace-rules");
        expect((yield* site.submit(operator, stop)).status).toBe(403);
        const marker = yield* site.readRelease;
        expect(marker.text).not.toBe(site.bytes);
        expect((yield* site.approve(stop)).status).toBe(200);
        const rows = {
          ...(yield* site.snapshot).storage,
          "migration:reservations:stale": {},
        };
        yield* site.loadSnapshot({
          ...rows,
          ["handover:execution:" + "c".repeat(64)]: {},
        });
        const broken = yield* site.snapshot;
        expect((yield* site.submit(operator, stop)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(broken);
        yield* site.loadSnapshot(rows);
        yield* site.run(pause, site.paused);
        expect(yield* site.readRelease).toEqual(marker);
        const pin = yield* site.stage(activate);
        expect((yield* site.approve(pin)).status).toBe(200);
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        const recover = yield* site.stage(restorePaused);
        expect((yield* site.approve(recover)).status).toBe(200);
        const intact = (yield* site.snapshot).storage;
        yield* site.loadSnapshot({
          ...intact,
          ["handover:execution:" + "a".repeat(64)]: {},
        });
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, recover)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        expect(yield* site.readRelease).toEqual(marker);
        yield* site.loadSnapshot(intact);
        yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: site.first,
        });
        expect((yield* site.readRelease).text).toBe(site.bytes + "\n");
      }),
    ),
  30_000,
);

test(
  "signed Import keeps Pause, Activate and Restore readable at capacity",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { staffed, importOrder, imported, first } = site;
        const people = Array.from(
          { length: 62 },
          (_, i) => "user:participant-" + i,
        );
        const expires = (yield* Clock.currentTimeMillis) + 600_000;
        yield* site.configure({
          ...staffed,
          policy: {
            ...staffed.policy,
            members: [
              ...staffed.policy.members,
              ...people.map((principal) => ({ principal, team: "ops" })),
            ],
          },
          expiries: [
            ...staffed.expiries,
            ...people.map((principal) => ({ principal, expires })),
          ],
        });
        // Each new R2 version needs its own fresh signed approval. Use
        // different requesters so the executions occupy distinct rows.
        const store = yield* host.bucket;
        const rewrite = Effect.promise(() => store.put("release", site.bytes));
        for (const requester of people.slice(0, 61)) {
          yield* rewrite;
          yield* site.run(importOrder, imported, {
            requester,
            approver: reviewer,
          });
        }
        const keys = Effect.map(site.snapshot, ({ storage }) =>
          executionKeys(storage),
        );
        expect(yield* keys).toHaveLength(61);
        yield* rewrite;
        const extra = yield* site.stage(importOrder, {
          requester: people.at(-1),
          approver: reviewer,
        });
        expect((yield* site.approve(extra)).status).toBe(200);
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, extra)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);

        // A renewal of an existing order needs no new execution slot.
        const renewed = yield* site.run(importOrder, imported, {
          requester: "user:participant-0",
          approver: reviewer,
        });
        expect((yield* site.submit(operator, renewed)).status).toBe(200);
        expect(yield* keys).toHaveLength(61);
        const paused = yield* site.run(pause, site.paused);
        const active = yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: first,
        });
        const restored = yield* site.run(restore, {
          epoch: 4,
          writer: "pilot",
          pointer: first,
        });
        expect(yield* keys).toHaveLength(64);
        for (const [step, pin] of [
          [pause, paused],
          [activate, active],
          [restore, restored],
        ] as const) {
          yield* site.pinReceipt(step);
          expect((yield* site.readReceipt(operator, pin)).status).toBe(200);
        }
      }),
    ),
  60_000,
);

test(
  "a replacement approver reads the committed Activate without a new execution",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active } = yield* activateSite(site, host);
        const other = yield* site.stage(activate, covered, site.applied);
        expect((yield* site.approve(other, covered.approver)).status).toBe(200);
        const before = yield* site.snapshot;
        const response = yield* site.submit(operator, other);
        expect(response.status).toBe(200);
        expect(yield* Effect.promise<unknown>(() => response.json())).toEqual({
          epoch: 3,
          writer: "coordinator",
          pointer: site.state,
        });
        expect(yield* site.snapshot).toEqual(before);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "a legacy active history at 64 executions can still reopen the pilot, beyond signed inspection",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const imported = yield* site.importPilot;
        const { active } = yield* activateSite(site, host);
        const snapshot = yield* site.snapshot;
        const staged = yield* decodeRecord(execution(snapshot, imported));
        const storage = { ...snapshot.storage };
        // Pre-index histories also predate the supplemental pin.
        delete storage["migration:executed-imports"];
        delete storage["migration:current-import"];
        for (let i = 0; i < 60; i++) {
          const digest = i.toString(16).padStart(64, "0");
          storage["handover:approval:" + digest] = { ...staged, digest };
          storage["handover:execution:" + digest] = { ...staged, digest };
        }
        expect(executionKeys(storage)).toHaveLength(64);
        yield* site.loadSnapshot(storage);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const restored = yield* site.run(
          restore,
          { epoch: 4, writer: "pilot", pointer: site.state },
          undefined,
          site.applied,
        );
        yield* host.restart;
        const after = yield* site.snapshot;
        expect(executionKeys(after.storage)).toHaveLength(65);
        const approved = yield* decodeRecord(reopening(after));
        expect(execution(after, restored)).toEqual(approved);
        const bucket = yield* host.bucket;
        const pointer = yield* Effect.promise(() => bucket.head("release"));
        expect(pointer?.customMetadata?.["approval"]).toBe(
          restored + ":" + approved.approvedAt,
        );
        expect((yield* site.readRelease).text).toBe(
          (yield* json(site.state)) + "\n",
        );
        yield* site.pinReceipt(restore, site.applied);
        const response = yield* site.readReceipt(operator, restored);
        expect(response.status).toBe(409);
        expect(yield* Effect.promise(() => response.text())).toBe("");
      }),
    ),
  30000,
);

test.each(["Import", "Request", "offer"])(
  "conflicting Import windows block %s",
  (path) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const first = yield* site.importPilot;
        const earlier = yield* decodeRecord(
          execution(yield* site.snapshot, first),
        );
        yield* publish(site, host);
        const instruction = {
          _tag: "Import",
          scope,
          original: site.state,
          expected: site.state,
        };
        const second = yield* site.run(
          instruction,
          { epoch: 1, writer: "pilot", pointer: site.state },
          parties,
          site.applied,
        );
        let pin = second;
        if (path === "Import") {
          yield* publish(site, host);
          pin = yield* site.stage(instruction, covered, site.applied);
          expect((yield* site.approve(pin, covered.approver)).status).toBe(200);
        } else {
          yield* site.run(
            pause,
            { epoch: 2, writer: "paused", pointer: site.state },
            parties,
            site.applied,
          );
          yield* site.run(
            activate,
            { epoch: 3, writer: "coordinator", pointer: site.state },
            parties,
            site.applied,
          );
          if (path === "offer")
            yield* site.configure({
              ...site.staffed,
              policy: {
                ...site.staffed.policy,
                changeScope: { organizationId: "example", projectId: "app" },
              },
            });
        }
        const snapshot = yield* site.snapshot;
        const later = yield* decodeRecord(execution(snapshot, second));
        const changed = {
          ...later,
          approvedAt: earlier.approvedAt - 2,
          authority: { ...later.authority, expires: earlier.approvedAt },
        };
        // Change both copies so only the conflicting windows block Import.
        const comparison = snapshot.storage["migration:current-import"];
        if (!comparison || typeof comparison !== "object")
          return yield* Effect.die("Missing Import comparison");
        yield* site.loadSnapshot({
          ...snapshot.storage,
          "migration:current-import": { ...comparison, execution: changed },
          ["handover:execution:" + second]: changed,
          ["handover:approval:" + second]: changed,
        });
        const before = yield* site.snapshot;
        const { post, target } = site.candidate;
        if (path === "Import")
          expect((yield* site.submit(operator, pin)).status).toBe(409);
        else if (path === "Request")
          expect(
            (yield* post(operator, { action: "Request", target }, scope, "3"))
              .status,
          ).toBe(409);
        else {
          const response = yield* post(
            operator,
            {},
            scope,
            "3",
            "/_environment",
          );
          const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
            yield* success(response),
          );
          expect(view.actions).toEqual([]);
        }
        expect(yield* site.snapshot).toEqual(before);
      }),
    ),
  30000,
);
