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
