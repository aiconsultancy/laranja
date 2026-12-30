import { expect, test } from "bun:test";

import { Effect } from "effect";

import {
  activateSite,
  drill,
  parties,
  pause,
  restore,
} from "./approval-site-fixture.ts";
import { human as operator, scope } from "./signed-fixture.ts";

const index = "migration:executed-imports";

test.each(["execution", "index"] as const)(
  "Import custody survives restart and refuses an incomplete %s",
  (missing) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const { post, target } = site.candidate;
        const unused = yield* site.stage(site.importOrder, parties, {
          ...site.earlier,
          operation: target.operation,
        });
        expect((yield* site.approve(unused)).status).toBe(200);
        const { active } = yield* activateSite(site, host);
        const { storage } = yield* site.snapshot;
        const key = "handover:execution:" + pin;
        const damaged = { ...storage };
        delete damaged[missing === "execution" ? key : index];
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        const operation = site.earlier.operation;
        const { plan } = site.earlier;
        const before = yield* site.snapshot;
        expect(before.storage["handover:approval:" + pin]).toBeDefined();
        for (const action of ["Request", "Rollback"]) {
          const proposed =
            action === "Request" ? target.plan : { ...plan, id: plan.evidence };
          const response = yield* post(
            operator,
            {
              action,
              target: {
                ...target,
                operation:
                  missing === "execution" ? operation : target.operation,
                plan: proposed,
              },
            },
            scope,
            "3",
          );
          expect(response.status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        expect(storage[index]).toHaveLength(2);
        expect(storage[index]).toContain(pin);
        expect(storage[index]).not.toContain(unused);
        if (missing === "index") {
          expect((yield* site.readReceipt(operator, active)).status).toBe(200);
          yield* site.run(
            restore,
            { epoch: 4, writer: "pilot", pointer: site.state },
            parties,
            site.applied,
          );
          expect((yield* site.snapshot).storage[index]).toBeUndefined();
          return;
        }
        const diagnostic = yield* site.readReceipt(operator, active);
        expect(diagnostic.status).toBe(409);
        expect(
          yield* Effect.promise<unknown>(() => diagnostic.json()),
        ).toMatchObject({ importExecution: "unverified" });
        for (const invalid of [null, [], [pin, pin], [pin, unused]]) {
          yield* site.loadSnapshot({ ...storage, [index]: invalid });
          const saved = yield* site.snapshot;
          expect(
            (yield* post(operator, { action: "Request", target }, scope, "3"))
              .status,
          ).toBe(409);
          expect(yield* site.snapshot).toEqual(saved);
        }
        yield* site.loadSnapshot(storage);
        expect(
          (yield* post(operator, { action: "Request", target }, scope, "3"))
            .status,
        ).toBe(200);
      }),
    ),
  30_000,
);

test(
  "Import custody cannot be reconstructed from uncertain signed staging",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const signed = yield* site.importPilot;
        const { storage } = yield* site.snapshot;
        const order = yield* site.stage(pause);
        expect((yield* site.approve(order)).status).toBe(200);
        const damaged = { ...(yield* site.snapshot).storage };
        delete damaged[index];
        yield* site.loadSnapshot(damaged);
        yield* host.restart;
        const before = yield* site.snapshot;
        expect((yield* site.submit(operator, order)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        const store = yield* host.bucket;
        yield* Effect.promise(() => store.put("release", site.bytes));
        yield* site.stage(site.importOrder);
        expect((yield* site.approve(signed)).status).toBe(200);
        const restored = yield* site.snapshot;
        expect((yield* site.submit(operator, signed)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(restored);
        expect(restored.storage["migration:source"]).toEqual(
          storage["migration:source"],
        );
      }),
    ),
  30_000,
);
