import { expect, test } from "bun:test";

import { Effect } from "effect";

import { assessPreviewRevocation } from "../src/hosts/preview-revocation.ts";
import { trial, trace } from "./preview-revocation-fixture.ts";

test("require the direct API to deny anonymous and client GET and PUT even before the preview closes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const phase of [
        "before",
        "beforeRemoval",
        "afterRemoval",
        "afterReplacement",
      ] as const) {
        const period = trace[phase];
        for (const role of ["anonymousApi", "clientApi"] as const) {
          const pair = period[role];
          for (const method of ["read", "write"] as const) {
            const probe = pair[method];
            for (const patch of [
              { status: 200 },
              { decision: "grant-revoked" },
              { mutationApplied: true },
              { protectedDataDisclosed: true },
              { actor: trial.context.assertionRef },
              { backend: trial.sibling.backend },
              { apiOrigin: trial.sibling.origin },
              { run: "e".repeat(64) },
              { target: { ...probe.target, path: "/other" } },
              { completedAt: period.completedAt + 1 },
            ]) {
              const altered = {
                ...period,
                [role]: { ...pair, [method]: { ...probe, ...patch } },
              };
              const error = yield* Effect.flip(
                assessPreviewRevocation(trial, { ...trace, [phase]: altered }),
              );
              expect(["evidence", "identity", "timing"]).toContain(
                error.reason,
              );
            }
            const omitted = {
              ...period,
              [role]: { ...pair, [method]: undefined },
            };
            expect(
              (yield* Effect.flip(
                assessPreviewRevocation(trial, { ...trace, [phase]: omitted }),
              )).reason,
            ).toBe("evidence");
          }
        }
      }
    }),
  ));

test("bind API reads to the baseline before PUTs and to continuous controls after revocation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const role of ["clientApi", "anonymousApi"] as const) {
        const { before, beforeRemoval, afterReplacement } = trace;
        const latest = afterReplacement[role];
        const at = afterReplacement.replacementControl.startedAt;
        const collision = {
          ...afterReplacement,
          [role]: { ...latest, write: { ...latest.write, completedAt: at } },
          health: { ...afterReplacement.health, completedAt: at },
          sibling: { ...afterReplacement.sibling, completedAt: at },
          control: {
            read: { ...afterReplacement.control.read, completedAt: at },
            write: { ...afterReplacement.control.write, completedAt: at },
          },
        };
        const overlap = {
          ...before,
          [role]: {
            ...before[role],
            read: {
              ...before[role].read,
              completedAt: before.originalSubject.write.startedAt,
            },
          },
        };
        const late = {
          ...beforeRemoval,
          health: {
            ...beforeRemoval.health,
            startedAt: beforeRemoval.startedAt + 1,
          },
          [role]: {
            ...beforeRemoval[role],
            read: {
              ...beforeRemoval[role].read,
              startedAt: beforeRemoval.startedAt,
            },
          },
        };
        for (const patch of [
          { before: overlap },
          { beforeRemoval: late },
          { afterReplacement: collision },
        ]) {
          const denied = yield* Effect.flip(
            assessPreviewRevocation(trial, { ...trace, ...patch }),
          );
          expect(denied.reason).toBe("timing");
        }
      }
    }),
  ));
