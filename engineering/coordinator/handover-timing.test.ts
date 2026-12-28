import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import {
  decodeRecord,
  deliverAfterActivate,
  drill,
} from "./approval-site-fixture.ts";
import { JournalEntry } from "./journal.ts";
import {
  human as operator,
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
          decisions.push(timed);
          gate[key] = timed;
          gate["handover:approval:" + approval.digest] = timed;
        }
        const imported = decisions.find(
          (item) => item.order.instruction._tag === "Import",
        );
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
          yield* check(waiting, patch, status);
          yield* check(settled, patch, status);
        }
        // A second order for the final generation can be approved
        // earlier, but must remain usable until the lower generation ran.
        const repeated = "c".repeat(64);
        const versions = (expires: number, version: string) => ({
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
        });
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
