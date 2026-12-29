import { expect, test } from "bun:test";

import { Effect } from "effect";

import {
  backup,
  covered,
  decodeRecord,
  drill,
  execution,
  pause,
  restorePaused,
} from "./approval-site-fixture.ts";
import {
  approvalKey,
  reopeningAttemptsKey,
  reopeningKey,
} from "./handover-approval.ts";
import { human as operator, scope } from "./signed-fixture.ts";

test.each(["attempt", "confirmation", "earlier attempt", "repeat stamp"])(
  "a contradictory Restore cannot be renewed or completed (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        const other = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(other, backup)).status).toBe(200);
        yield* site.stage(restorePaused);
        const fence = yield* site.readRelease;
        const key = scope + "/approval-fault";
        yield* site.put(
          key,
          fault === "confirmation" ? "lose-reopening" : "fail-reopening",
        );
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        const { storage } = yield* site.snapshot;
        const admitted = yield* decodeRecord(
          storage["handover:execution:" + pin],
        );
        const changed = {
          ...admitted,
          authority: {
            ...admitted.authority,
            expires: admitted.authority.expires - 1,
          },
        };
        const approvals =
          fault === "earlier attempt"
            ? [{ ...admitted, approvedAt: admitted.approvedAt - 1 }]
            : fault === "repeat stamp"
              ? [admitted, admitted]
              : [changed];
        // An existing later approval cannot mask damage to the old attempt.
        expect((yield* site.approve(pin)).status).toBe(200);
        const latest = (yield* site.snapshot).storage[
          approvalKey(admitted.digest)
        ];
        const damaged = {
          ...storage,
          [approvalKey(admitted.digest)]: latest,
          [reopeningAttemptsKey]:
            fault === "confirmation"
              ? undefined
              : { fence: fence.version, approvals },
          [reopeningKey]: fault === "confirmation" ? changed : undefined,
        };
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        for (const [order, parties] of [
          [pin, undefined],
          [other, covered],
        ] as const) {
          expect(yield* site.stage(restorePaused, parties)).toBe(order);
          const before = yield* site.snapshot;
          expect((yield* site.submit(operator, order)).status).toBe(409);
          expect((yield* site.approve(order, parties?.approver)).status).toBe(
            409,
          );
          expect(yield* site.snapshot).toEqual(before);
        }
        // The intact attempt and a genuine later renewal can still complete.
        yield* site.loadSnapshot(storage);
        yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        expect((yield* site.submit(operator, pin)).status).toBe(200);
        expect(execution(yield* site.snapshot, pin)).toEqual(admitted);
      }),
    ),
  30_000,
);
