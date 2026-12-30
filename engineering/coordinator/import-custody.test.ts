import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  activateSite,
  drill,
  signedImports,
  parties,
  pause,
  restore,
  unsignedImport,
  type Site,
} from "./approval-site-fixture.ts";
import { OrderDigest } from "./handover-order.ts";
import { ImportIndex, matchesImports, stagingKey } from "./import-custody.ts";
import { hasImport } from "./migration.ts";
import { human as operator, scope } from "./signed-fixture.ts";

const index = "migration:executed-imports";

test("even a damaged Import pin rules out both direct and unsigned admission", () => {
  const rows = new Map<string, unknown>();
  const store = { get: (key: string) => rows.get(key), list: () => [] };
  expect(hasImport(store)).toBe(false);
  expect(matchesImports(store, [])).toBe(true);
  rows.set(stagingKey, null);
  expect(hasImport(store)).toBe(true);
  expect(matchesImports(store, [])).toBe(false);
});

const refused = Effect.fnUntraced(function* (
  site: Site,
  operation: Site["applied"]["operation"],
) {
  const { post, target } = site.candidate;
  const { plan } = site.earlier;
  const before = yield* site.snapshot;
  for (const action of ["Request", "Rollback"]) {
    const proposal =
      action === "Request" ? target.plan : { ...plan, id: plan.evidence };
    const response = yield* post(
      operator,
      { action, target: { ...target, operation, plan: proposal } },
      scope,
      "3",
    );
    expect(response.status).toBe(409);
    expect(yield* site.snapshot).toEqual(before);
  }
  return before;
});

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
        const before = yield* refused(
          site,
          missing === "execution" ? site.earlier.operation : target.operation,
        );
        expect(before.storage["handover:approval:" + pin]).toBeDefined();
        const { executed, legacy } = yield* Schema.decodeUnknownEffect(
          ImportIndex,
        )(storage[index]);
        expect(legacy).toBeNull();
        expect(executed).toHaveLength(2);
        expect(executed).toContain(OrderDigest.make(pin));
        expect(executed).not.toContain(OrderDigest.make(unused));
        if (missing === "index") {
          // A surviving pin proves the index was lost. Keep Restore available.
          expect(before.storage["migration:current-import"]).toBeDefined();
          const partial = yield* site.readReceipt(operator, active);
          expect(partial.status).toBe(409);
          expect(
            yield* Effect.promise<unknown>(() => partial.json()),
          ).toMatchObject({ importExecution: "unverified" });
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
        for (const invalid of [
          null,
          executed,
          { executed },
          signedImports(),
          signedImports(pin, pin),
          signedImports(pin, unused),
        ]) {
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

test(
  "Import custody retains the exact superseded unsigned source",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const { storage } = yield* site.snapshot;
        yield* site.loadSnapshot(unsignedImport(storage, pin));
        const { active } = yield* activateSite(site, host);
        const intact = (yield* site.snapshot).storage;
        const key = "migration:legacy-source";
        const original = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
          intact[key],
        );
        const { post, target } = site.candidate;
        for (const damaged of [
          undefined,
          { ...original, version: "another" },
        ]) {
          yield* site.loadSnapshot({ ...intact, [key]: damaged });
          if (damaged === undefined) yield* host.restart;
          const before = yield* refused(
            site,
            damaged === undefined ? site.earlier.operation : target.operation,
          );
          const read = yield* site.readReceipt(operator, active);
          expect(read.status).toBe(409);
          expect(
            yield* Effect.promise<unknown>(() => read.json()),
          ).toMatchObject({ importExecution: "unverified" });
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot(intact);
        expect(
          (yield* post(operator, { action: "Request", target }, scope, "3"))
            .status,
        ).toBe(200);
      }),
    ),
  30000,
);
