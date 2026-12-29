import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Generation } from "../../src/release/index.ts";
import {
  activateSite,
  deliverAfterActivate,
  decodeRecord,
  drill,
  execution,
  inspect,
  parties,
  restore,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import { Authority, JournalEntry } from "./journal.ts";
import {
  access,
  human as operator,
  observer,
  reviewer,
  scope,
} from "./signed-fixture.ts";

test(
  "the Activate and Restore rules cannot return after intermediate decisions",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, send } = yield* activateSite(site, host);
        const { target } = site.candidate;
        const earlier = {
          ...target,
          operation: Target.fields.operation.make("early"),
        };
        yield* site.configure(site.staffed);
        yield* send(operator, "Request", earlier);
        yield* send(operator, "Cancel", earlier);
        yield* send(operator, "Request", target);
        yield* send(operator, "Cancel", target);
        yield* site.configure(site.staffed);
        const snapshotBefore = yield* site.snapshot;
        const { storage } = snapshotBefore;
        const activation = yield* decodeRecord(
          execution(snapshotBefore, active),
        );
        const changed = Effect.fnUntraced(function* (
          operation: typeof target.operation,
          policyVersion: typeof activation.authority.policyVersion,
        ) {
          const patch: Record<string, unknown> = {};
          for (const key of ["admit:" + operation, "Cancel:" + operation]) {
            const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
              storage[key],
            );
            patch[key] = {
              ...row,
              authority: { ...row.authority, policyVersion },
            };
          }
          return patch;
        });
        yield* inspect(
          site,
          active,
          {
            ...storage,
            ...(yield* changed(
              target.operation,
              activation.authority.policyVersion,
            )),
          },
          409,
        );
        yield* inspect(site, active, storage, 200);
        yield* site.configure(site.staffed);
        const restored = yield* site.run(
          restore,
          { epoch: 4, writer: "pilot", pointer: site.state },
          parties,
          site.applied,
        );
        yield* site.pinReceipt(restore, site.applied);
        const snapshot = yield* site.snapshot;
        const decision = yield* decodeRecord(execution(snapshot, restored));
        yield* site.configure(site.staffed);
        yield* inspect(site, restored, snapshot.storage, 200);
        yield* inspect(
          site,
          restored,
          {
            ...snapshot.storage,
            ...(yield* changed(
              earlier.operation,
              decision.authority.policyVersion,
            )),
          },
          409,
        );
      }),
    ),
  30000,
);

test(
  "a previous refresh precedes rollback dispatch, reconciliation and settlement",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const report = {
          target: live,
          observer,
          healthy: false,
          observedAt: yield* Clock.currentTimeMillis,
        };
        yield* site.put(scope + "/observation", report);
        yield* send(observer, "Observe", live);
        const { plan } = site.applied;
        if (!plan.evidence)
          return yield* Effect.die("Missing imported evidence");
        const rollback = yield* Schema.decodeEffect(Target)({
          ...site.applied,
          operation: "recover",
          generation: live.generation,
          plan: { ...plan, id: plan.evidence },
        });
        yield* send(operator, "Rollback", rollback);
        const observedAt = yield* Clock.currentTimeMillis;
        expect(observedAt).toBeGreaterThan(report.observedAt);
        yield* site.put(scope + "/observation", { ...report, observedAt });
        expect(
          (yield* site.candidate.post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        yield* send(operator, "Deliver", rollback);
        const acknowledged = (yield* site.snapshot).storage;
        const target = yield* Schema.decodeEffect(Target)({
          ...rollback,
          generation: rollback.generation + 1,
        });
        const key = "admit:" + rollback.operation;
        const row = yield* Schema.decodeUnknownEffect(JournalEntry)(
          acknowledged[key],
        );
        const conflict = {
          ["refresh:" + live.operation]: {
            ...report,
            observedAt,
            authority: { ...row.authority, policyVersion: "replacement" },
          },
        };
        yield* inspect(site, active, { ...acknowledged, ...conflict }, 409);
        yield* inspect(site, active, acknowledged, 200);
        expect(
          (yield* site.candidate.recovery(operator, "Reconcile", target, "3"))
            .status,
        ).toBe(200);
        const reconciled = (yield* site.snapshot).storage;
        yield* site.configure(site.staffed);
        yield* site.put(scope + "/observation", {
          target,
          observer,
          healthy: true,
          observedAt: yield* Clock.currentTimeMillis,
        });
        yield* send(observer, "Observe", target);
        const settled = (yield* site.snapshot).storage;
        for (const storage of [reconciled, settled]) {
          yield* inspect(site, active, { ...storage, ...conflict }, 409);
          yield* inspect(site, active, storage, 200);
        }
        // A later renewal can prove the refresh policy still held at
        // dispatch, even if inspection uses a different policy. An Admin
        // under the rollback rules can be a verifier under the next rules.
        const decision = yield* decodeRecord(
          execution(yield* site.snapshot, active),
        );
        const appliedAt = yield* Schema.decodeUnknownEffect(Schema.Natural)(
          acknowledged["appliedAt"],
        );
        const state = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.recovering,
        )(acknowledged["state"]);
        for (const actor of [operator, reviewer]) {
          for (const approvedAt of [appliedAt, appliedAt + 1]) {
            yield* inspect(
              site,
              active,
              {
                ...acknowledged,
                ...conflict,
                state: { ...state, executor: actor },
                [key]: {
                  ...row,
                  input: { ...row.input, actor },
                  authority: { ...row.authority, policyVersion: "reservation" },
                },
                ["handover:approval:" + active]: {
                  ...decision,
                  approvedAt,
                  authority: {
                    ...decision.authority,
                    policyVersion: "replacement",
                  },
                },
              },
              actor === reviewer && approvedAt > appliedAt ? 409 : 200,
            );
          }
        }
        // A changed rollback policy must start after the previous observation's refresh.
        for (const expires of [observedAt, observedAt + 1]) {
          yield* inspect(
            site,
            active,
            {
              ...acknowledged,
              [key]: {
                ...row,
                authority: {
                  ...row.authority,
                  expires,
                  policyVersion: "later",
                },
              },
            },
            expires === observedAt ? 409 : 200,
          );
        }
      }),
    ),
  30000,
);

test(
  "an early refresh can precede a later renewal and cancellation under another policy",
  () =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const report = {
          target: live,
          observer,
          healthy: true,
          observedAt: yield* Clock.currentTimeMillis,
        };
        yield* site.put(scope + "/observation", report);
        yield* send(observer, "Observe", live);
        yield* site.configure(site.staffed);
        const observedAt = yield* Clock.currentTimeMillis;
        yield* site.put(scope + "/observation", { ...report, observedAt });
        expect(
          (yield* site.candidate.post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        const { target } = yield* access(
          host,
          keys,
          Generation.make(live.generation),
          Target.fields.operation.make("later"),
        );
        yield* site.configure(site.staffed);
        expect((yield* site.approve(active, reviewer)).status).toBe(200);
        yield* send(operator, "Request", target);
        yield* send(operator, "Cancel", target);
        const snapshot = yield* site.snapshot;
        const { storage } = snapshot;
        const key = "refresh:" + live.operation;
        const { authority } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({ authority: Authority }),
        )(storage[key]);
        const renewal = yield* decodeRecord(
          storage["handover:approval:" + active],
        );
        expect(renewal.approvedAt).toBeGreaterThan(observedAt);
        const cancelled = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage["Cancel:later"],
        );
        expect(cancelled.authority?.policyVersion).toBe(
          renewal.authority.policyVersion,
        );
        yield* site.configure(site.staffed);
        yield* inspect(site, active, storage, 200);
        // Tighten the refresh window without waiting for its real expiry.
        const earlier = {
          ...storage,
          [key]: {
            ...report,
            observedAt,
            authority: { ...authority, expires: observedAt + 1 },
          },
        };
        yield* inspect(site, active, earlier, 200);
        // An older reservation may also expire before the refresh.
        // Then the only legal slot lies between Request and Cancel.
        const reservation = yield* Schema.decodeUnknownEffect(JournalEntry)(
          storage["admit:later"],
        );
        yield* inspect(
          site,
          active,
          {
            ...earlier,
            ["admit:later"]: {
              ...reservation,
              authority: {
                ...reservation.authority,
                policyVersion: "reservation",
                expires: observedAt,
              },
            },
          },
          200,
        );
        yield* inspect(
          site,
          active,
          {
            ...earlier,
            ["Cancel:later"]: {
              ...cancelled,
              authority: { ...cancelled.authority, expires: observedAt },
            },
          },
          409,
        );
      }),
    ),
  30000,
);
