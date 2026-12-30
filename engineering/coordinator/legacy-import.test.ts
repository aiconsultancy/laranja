import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { type Brand, Clock, Effect, Option, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { Generation } from "../../src/release/index.ts";
import {
  activateSite,
  unsignedImport,
  decodeRecord,
  drill,
  signedImports,
  execution,
  inspect,
  parties,
  restore,
  type Site,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import { advance, matchesDesired, pointerKey } from "./desired.ts";
import { OrderDigest } from "./handover-order.ts";
import type { InspectionStore } from "./handover.ts";
import {
  ImportIndex,
  ImportInventoryDigest,
  inventoryDigest,
} from "./import-custody.ts";
import {
  FrozenPolicy,
  frozenStore,
  upgradeLegacyImport,
  upgradeLegacyStaticImport,
} from "./legacy-import.ts";
import {
  FrozenImportDigest,
  importedOperations,
  reservationKey,
} from "./migration.ts";
import {
  human as operator,
  observer,
  reviewer,
  runner,
  scope,
} from "./signed-fixture.ts";
import { applyOrigin, readOrigin } from "./static-origin.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
export type FrozenImportContract = Has<
  "FrozenImportDigest",
  Parameters<typeof upgradeLegacyImport>[2]
>;

export type InventoryContract = Has<
  "ImportInventoryDigest",
  ReturnType<typeof inventoryDigest>
>;
test("the conversion binds a separate inventory of ordered Import digests", () => {
  const pin = inventoryDigest([]);
  const expected = hash("laranja.import-inventory.v1\0");
  expect(Schema.encodeOption(ImportInventoryDigest)(pin)).toEqual(
    Option.some(expected),
  );
  expect(Schema.is(ImportInventoryDigest)(expected.toUpperCase())).toBe(false);
  expect(Schema.is(ImportInventoryDigest)(expected.slice(1))).toBe(false);
});

test("the frozen export pin is an exact lowercase SHA-256", () => {
  const valid = hash("snapshot");
  const pin = FrozenImportDigest.make(valid);
  expect(Schema.encodeOption(FrozenImportDigest)(pin)).toEqual(
    Option.some(valid),
  );
  expect(Schema.is(FrozenImportDigest)(valid.toUpperCase())).toBe(false);
  expect(Schema.is(FrozenImportDigest)(valid.slice(1))).toBe(false);
});

test("frozen scans seek past the cursor and stop at the prefix boundary", () => {
  const keys = Array.from({ length: 131 }, (_, i) => "order:" + (i + 1)).sort();
  const kv = frozenStore(
    Object.fromEntries(
      ["count", ...keys, "refresh:later"].map((key) => [key, true]),
    ),
  );
  const page = (startAfter: string) =>
    Array.from(
      kv.list({ prefix: "order:", startAfter, limit: 64 }),
      ([key]) => key,
    );
  expect(page("count")).toEqual(keys.slice(0, 64));
  expect(page(keys[63] ?? "")).toEqual(keys.slice(64, 128));
  expect(page(keys[127] ?? "")).toEqual(keys.slice(128));
  expect(page("refresh:later")).toEqual([]);
});

function checkLookup(rows: Record<string, unknown>, distinct: boolean) {
  const keys = Object.keys(rows).sort();
  const probes: string[] = [];
  const kv: InspectionStore = {
    get: (key) => rows[key],
    *list({ prefix, startAfter, limit }) {
      expect(limit).toBe(1);
      expect(prefix).toBe(reservationKey + ":");
      ok(startAfter);
      probes.push(startAfter);
      const key = keys.find((k) => k.startsWith(prefix) && k > startAfter);
      if (key) yield [key, rows[key]];
    },
  };
  const occupied = importedOperations(kv, scope);
  ok(occupied);
  const cases = [
    ["a", false],
    ["earlier", true],
    ["earlier-1", false],
    ["initial", true],
    ["past-99", distinct],
    ["past-999", distinct],
    ["past-999-a", false],
    ["z", false],
  ] as const;
  for (const [label, expected] of cases)
    expect(occupied.has(Target.fields.operation.make(label))).toBe(expected);
  expect(probes).toHaveLength(cases.length);
  const source = rows["migration:source"];
  ok(Schema.is(Schema.JsonObject)(source));
  expect(
    importedOperations(
      {
        ...kv,
        get: (key) =>
          key === "migration:source"
            ? { ...source, version: "changed" }
            : rows[key],
      },
      scope,
    ),
  ).toBeUndefined();
  const end = keys.find((k) => k.startsWith(reservationKey + ":~!"));
  ok(end);
  const terminal = rows[end];
  ok(Schema.is(Schema.JsonObject)(terminal));
  for (const damaged of [
    undefined,
    { ...terminal, digest: hash("other") },
    { ...terminal, previous: null },
  ]) {
    const corrupt = {
      ...kv,
      *list(): IterableIterator<[string, unknown]> {
        if (damaged) yield [end, damaged];
      },
    };
    expect(
      importedOperations(corrupt, scope)?.has(
        Target.fields.operation.make("z"),
      ),
    ).toBeUndefined();
  }
}

const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const checkTransitions = Effect.fnUntraced(function* (
  snapshot: Effect.Success<Site["snapshot"]>,
  history: Record<string, unknown>,
  site: Site,
  policy: typeof FrozenPolicy.Type,
) {
  const convert = Effect.fnUntraced(function* (patch: Record<string, unknown>) {
    const text = yield* encode({ ...history, ...patch });
    return upgradeLegacyImport(
      text,
      scope,
      FrozenImportDigest.make(hash(text)),
      policy,
    );
  });
  const missing: Record<string, undefined> = {};
  for (const [key, raw] of Object.entries(snapshot.storage)) {
    if (!key.startsWith("handover:execution:")) continue;
    const step = yield* decodeRecord(raw);
    const { instruction } = step.order;
    for (const bad of [
      { ...step, approvedAt: step.authority.expires },
      {
        ...step,
        authority: {
          ...step.authority,
          delegation: site.staffed.delegations[0],
        },
      },
    ]) {
      const badAuthority = yield* convert({
        [key]: bad,
        ["handover:approval:" + step.digest]: bad,
      });
      expect(badAuthority).toBeUndefined();
    }
    if (instruction._tag === "Import") continue;
    const inconsistent = {
      ...step,
      approvedAt: 1,
      authority: { ...step.authority, expires: 2 },
    };
    expect(
      yield* convert({
        [key]: inconsistent,
        ["handover:approval:" + step.digest]: inconsistent,
      }),
    ).toBeUndefined();
    const digest = "f".repeat(64);
    const duplicate = yield* convert({
      ["handover:execution:" + digest]: { ...step, digest },
    });
    expect(duplicate).toBeUndefined();
    const shifted = yield* convert({
      [key]: {
        ...step,
        order: {
          ...step.order,
          instruction: { ...instruction, epoch: instruction.epoch + 1 },
        },
      },
    });
    expect(shifted).toBeUndefined();
    missing[key] = undefined;
    ok(yield* convert(missing));
  }
  expect(Object.keys(missing)).toHaveLength(2);
  for (const key of [
    "handover:reopening",
    "handover:reopening-attempts",
    "order:99",
    "recovery:hold",
    "recovery:resume-rollback:recover",
    "recovery:reconcile:recover",
    "refresh:recover",
    "recovery:unknown:promotion",
  ])
    expect(yield* convert({ [key]: {} })).toBeUndefined();
});

const archive = Effect.fnUntraced(function* (
  site: Site,
  initial: Effect.Success<Site["snapshot"]>,
  pin: string,
  distinct: boolean,
  policy: typeof FrozenPolicy.Type,
) {
  const snapshot = yield* site.snapshot;
  const staged = yield* decodeRecord(execution(initial, pin));
  const history = { ...snapshot.storage };
  delete history["migration:executed-imports"];
  const final = {
    ...staged,
    order: {
      ...staged.order,
      target: site.applied,
      instruction: {
        _tag: "Import",
        scope,
        original: site.state,
        expected: site.state,
      },
    },
  };
  // Archive synthetic Import rows before installing the new reader.
  // The real signed activation, observation and rollback use Workerd.
  for (let i = 0; i < (distinct ? 1020 : 1021); i++) {
    const digest = i.toString(16).padStart(64, "0");
    const original = {
      ...site.first,
      generation: i + 21,
      current: hash("release-" + i),
      currentEvidence: hash("evidence-" + i),
    };
    const target = {
      ...site.earlier,
      operation: "past-" + i,
      generation: original.generation,
      plan: {
        ...site.earlier.plan,
        release: original.current,
        evidence: original.currentEvidence,
      },
    };
    const order = distinct
      ? {
          ...staged.order,
          target,
          instruction: {
            _tag: "Import",
            scope,
            original,
            expected: original,
          },
        }
      : final.order;
    history["handover:approval:" + digest] = { ...final, order, digest };
    history["handover:execution:" + digest] = {
      ...final,
      order,
      digest,
    };
  }
  if (distinct) {
    // The signed transfer retained two Imports, Pause and Activate.
    const { executed: digests } = yield* Schema.decodeUnknownEffect(
      ImportIndex,
    )(snapshot.storage["migration:executed-imports"]);
    for (const count of [64, 65]) {
      const rows = { ...snapshot.storage };
      const indexed = [...digests];
      for (let i = 0; i < count - 4; i++) {
        const pin = OrderDigest.make(i.toString(16).padStart(64, "0"));
        const key = "handover:execution:" + pin;
        indexed.push(pin);
        rows[key] = history[key];
        rows[key.replace("execution", "approval")] = history[key];
      }
      if (count === 64)
        rows["migration:executed-imports"] = signedImports(...indexed);
      else delete rows["migration:executed-imports"];
      const text = yield* encode(rows);
      const digest = FrozenImportDigest.make(hash(text));
      const converted = upgradeLegacyImport(text, scope, digest, policy);
      const occupied = importedOperations(frozenStore(rows), scope, {
        now: policy.at,
        policy: { rules: policy.rules, authority: policy },
      });
      expect(
        Object.keys(rows).filter((k) => k.startsWith("handover:execution:")),
      ).toHaveLength(count);
      if (count === 64) {
        expect(occupied?.has(site.earlier.operation)).toBe(true);
        expect(converted).toBeUndefined();
      } else {
        expect(occupied).toBeUndefined();
        ok(converted);
        expect(
          importedOperations(frozenStore(converted), scope)?.has(
            site.earlier.operation,
          ),
        ).toBe(true);
        expect(
          upgradeLegacyImport(text, scope, digest, { ...policy, at: 0 }),
        ).toBeUndefined();
        const rules = { ...policy.rules, revoked: [policy.rules.observer] };
        expect(
          upgradeLegacyImport(text, scope, digest, { ...policy, rules }),
        ).toBeUndefined();
      }
    }
  } else {
    expect(history["migration:legacy-source"]).toEqual(
      initial.storage["migration:source"],
    );
    yield* checkTransitions(snapshot, history, site, policy);
  }
  const text = yield* encode(history);
  const digest = FrozenImportDigest.make(hash(text));
  const upgraded = upgradeLegacyImport(text, scope, digest, policy);
  ok(upgraded);
  checkLookup(upgraded, distinct);
  for (const [key, value] of Object.entries(history))
    expect(upgraded[key]).toEqual(value);
  const short = yield* encode(snapshot.storage);
  expect(
    upgradeLegacyImport(
      short,
      scope,
      FrozenImportDigest.make(hash(short)),
      policy,
    ),
  ).toBeUndefined();
  const missing = yield* encode({
    ...history,
    ["handover:execution:" + "0".repeat(64)]: undefined,
  });
  expect(upgradeLegacyImport(missing, scope, digest, policy)).toBeUndefined();
  const repeated = yield* encode(upgraded);
  expect(
    upgradeLegacyImport(
      repeated,
      scope,
      FrozenImportDigest.make(hash(repeated)),
      policy,
    ),
  ).toBeUndefined();
  const corrupt = yield* encode({
    ...history,
    "handover:execution:z": {},
  });
  expect(
    upgradeLegacyImport(
      corrupt,
      scope,
      FrozenImportDigest.make(hash(corrupt)),
      policy,
    ),
  ).toBeUndefined();
  return { history, upgraded };
});

test.each(["Request", "Approve", "view"])(
  "converted reservations still require the superseded Import approval for %s",
  (action) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const first = yield* site.importPilot;
        yield* activateSite(site, host);
        const snapshot = yield* site.snapshot;
        const earlier = yield* decodeRecord(execution(snapshot, first));
        const rows = { ...snapshot.storage };
        delete rows["migration:executed-imports"];
        // Add 61 synthetic signed stagings to the four actual executions.
        for (let i = 0; i < 61; i++) {
          const digest = i.toString(16).padStart(64, "0");
          const step = { ...earlier, digest };
          rows["handover:execution:" + digest] = step;
          rows["handover:approval:" + digest] = step;
        }
        const control = yield* host.control;
        const rules = yield* Effect.promise(() =>
          control.head(scope + "/rules"),
        );
        const policy = yield* Schema.decodeUnknownEffect(FrozenPolicy)({
          rules: site.staffed,
          policyVersion: rules?.version,
          at: yield* Clock.currentTimeMillis,
        });
        const text = yield* encode(rows);
        const converted = upgradeLegacyImport(
          text,
          scope,
          FrozenImportDigest.make(hash(text)),
          policy,
        );
        ok(converted);
        yield* site.loadSnapshot(converted);
        const { target, post } = site.candidate;
        const request = post(
          operator,
          { action: "Request", target },
          scope,
          "3",
        );
        if (action === "Approve") expect((yield* request).status).toBe(200);
        const intact = (yield* site.snapshot).storage;
        if (action === "Request") {
          // The remaining orders still reserve the same label. The lost
          // execution must nevertheless prevent a new admission.
          const lost = { ...intact };
          delete lost["handover:execution:" + first];
          yield* site.loadSnapshot(lost);
          yield* host.restart;
          const before = yield* site.snapshot;
          expect(before.storage["handover:approval:" + first]).toBeDefined();
          expect((yield* request).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
          const header = yield* Schema.decodeUnknownEffect(Schema.JsonObject)(
            intact[reservationKey],
          );
          for (const inventory of [undefined, hash("other")]) {
            yield* site.loadSnapshot({
              ...intact,
              [reservationKey]: { ...header, inventory },
            });
            expect((yield* request).status).toBe(409);
          }
          const digest = "f".repeat(64);
          const step = { ...earlier, digest };
          yield* site.loadSnapshot({
            ...lost,
            ["handover:execution:" + digest]: step,
            ["handover:approval:" + digest]: step,
          });
          expect((yield* request).status).toBe(409);
        }
        yield* site.loadSnapshot({
          ...intact,
          ["handover:approval:" + first]: undefined,
        });
        yield* host.restart;
        if (action === "view") {
          yield* site.configure({
            ...site.staffed,
            policy: {
              ...site.staffed.policy,
              changeScope: { organizationId: "example", projectId: "app" },
            },
          });
          const response = yield* post(
            operator,
            {},
            scope,
            "3",
            "/_environment",
          );
          expect(response.status).toBe(200);
          const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
            yield* Effect.promise<unknown>(() => response.json()),
          );
          expect(view.blockers).toContain(
            "Check the staging records and reserved operation labels.",
          );
          return;
        }
        const attempt =
          action === "Request"
            ? request
            : post(reviewer, { action: "Approve", target }, scope, "3");
        const before = yield* site.snapshot;
        expect((yield* attempt).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* site.loadSnapshot(intact);
        expect((yield* attempt).status).toBe(200);
      }),
    ),
  30_000,
);

test.each([false, true])(
  "an upgraded history over a thousand executions retains signed Rollback after failure (distinct %s)",
  (distinct) =>
    drill(
      (site, host) =>
        Effect.gen(function* () {
          const pin = yield* site.importPilot;
          const initial = yield* site.snapshot;
          if (!distinct)
            yield* site.loadSnapshot(unsignedImport(initial.storage, pin));
          const { live, send, active } = yield* activateSite(site, host);
          yield* send(operator, "Request");
          yield* send(reviewer, "Approve");
          yield* send(runner, "Start");
          yield* send(runner, "Deliver");
          yield* site.put(scope + "/observation", {
            observer,
            target: live,
            observedAt: yield* Clock.currentTimeMillis,
            healthy: false,
          });
          yield* send(observer, "Observe", live);
          const observedAt = yield* Clock.currentTimeMillis;
          yield* site.put(scope + "/observation", {
            observer,
            target: live,
            observedAt,
            healthy: false,
          });
          expect(
            (yield* site.candidate.post(
              observer,
              { target: live, observedAt },
              scope,
              "3",
              "/_observation",
            )).status,
          ).toBe(200);
          const control = yield* host.control;
          const rules = yield* Effect.promise(() =>
            control.head(scope + "/rules"),
          );
          const policy = yield* Schema.decodeUnknownEffect(FrozenPolicy)({
            rules: site.staffed,
            policyVersion: rules?.version,
            at: yield* Clock.currentTimeMillis,
          });
          const { history, upgraded } = yield* archive(
            site,
            initial,
            pin,
            distinct,
            policy,
          );
          if (!site.applied.plan.evidence)
            return yield* Effect.die("Missing imported evidence");
          const rollback = yield* Schema.decodeEffect(Target)({
            ...site.applied,
            operation: "recover",
            generation: live.generation,
            plan: { ...site.applied.plan, id: site.applied.plan.evidence },
          });
          const post = (action: string, operation = rollback.operation) =>
            site.candidate.post(
              operator,
              { action, target: { ...rollback, operation } },
              scope,
              "3",
            );
          // A partial restore might lose every archived execution but
          // retain a header or even just one reservation boundary.
          const short = (yield* site.snapshot).storage;
          const tail = Object.keys(upgraded).find((key) =>
            key.startsWith(reservationKey + ":~!"),
          );
          ok(tail);
          yield* inspect(site, active, short, 200);
          for (const key of [reservationKey, tail])
            yield* inspect(
              site,
              active,
              { ...short, [key]: upgraded[key] },
              409,
            );
          yield* site.loadSnapshot(history);
          expect((yield* post("Rollback")).status).toBe(409);
          const boundary = Object.keys(upgraded).find((key) =>
            key.startsWith(reservationKey + ":earlier!"),
          );
          ok(boundary);
          yield* site.loadSnapshot({ ...upgraded, [boundary]: undefined });
          expect((yield* post("Rollback", site.earlier.operation)).status).toBe(
            409,
          );
          if (distinct) {
            // A valid older export of this installation can have the same
            // source and epoch but lack one superseded staging.
            const id = (999).toString(16).padStart(64, "0");
            const earlier = yield* encode({
              ...history,
              ["handover:execution:" + id]: undefined,
              ["handover:approval:" + id]: undefined,
            });
            const prior = upgradeLegacyImport(
              earlier,
              scope,
              FrozenImportDigest.make(hash(earlier)),
              policy,
            );
            ok(prior);
            const label = Target.fields.operation.make("past-999");
            expect(
              importedOperations(frozenStore(prior), scope)?.has(label),
            ).toBe(false);
            yield* site.loadSnapshot({ ...prior, ...history });
            yield* host.restart;
            const before = yield* site.snapshot;
            expect((yield* post("Rollback", label)).status).toBe(409);
            expect(yield* site.snapshot).toEqual(before);
          }
          yield* site.loadSnapshot(upgraded);
          yield* host.restart;
          yield* site.configure({
            ...site.staffed,
            policy: {
              ...site.staffed.policy,
              changeScope: { organizationId: "example", projectId: "app" },
            },
          });
          const response = yield* site.candidate.post(
            operator,
            {},
            scope,
            "3",
            "/_environment",
          );
          expect(response.status).toBe(200);
          const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
            yield* Effect.promise<unknown>(() => response.json()),
          );
          expect(view.actions.some(({ action }) => action === "Rollback")).toBe(
            true,
          );
          yield* site.configure(site.staffed);
          if (distinct)
            expect(
              (yield* post(
                "Rollback",
                Target.fields.operation.make("past-999"),
              )).status,
            ).toBe(409);
          expect((yield* post("Rollback", site.earlier.operation)).status).toBe(
            409,
          );
          expect((yield* post("Rollback")).status).toBe(200);
          expect((yield* post("Rollback")).status).toBe(200);
          expect((yield* post("Deliver")).status).toBe(200);
          expect((yield* site.snapshot).provider).toMatchObject({
            switches: 4,
            target: { ...rollback, generation: live.generation + 1 },
          });
        }),
      Generation.make(1200),
    ),
  30000,
);

test(
  "a failed observation after static label reuse needs independent frozen origin proof",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const pin = yield* site.importPilot;
        const { live, send, active } = yield* activateSite(site, host);
        yield* send(operator, "Request");
        yield* send(reviewer, "Approve");
        yield* send(runner, "Start");
        const started = { ...(yield* site.snapshot).storage };
        delete started["migration:executed-imports"];
        yield* send(runner, "Deliver");
        const prior = {
          ...site.earlier,
          generation: Target.fields.generation.make(
            site.earlier.generation - 1,
          ),
          operation: live.operation,
        };
        // Replay the pre-upgrade static origin in a separate R2 prefix.
        // Unlike the trial provider it compares the full predecessor.
        const origin = yield* host.control;
        const desired = yield* host.bucket;
        expect(yield* applyOrigin(origin, null, prior, Effect.void)).toBe(
          "applied",
        );
        expect(
          yield* applyOrigin(origin, prior, site.earlier, Effect.void),
        ).toBe("applied");
        expect(
          yield* applyOrigin(origin, site.earlier, site.applied, Effect.void),
        ).toBe("applied");
        expect(
          yield* applyOrigin(origin, site.applied, live, Effect.void),
        ).toBe("applied");
        expect(yield* readOrigin(origin, scope)).toEqual(live);
        expect(yield* matchesDesired(desired, live)).toBe(true);
        yield* site.put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: false,
        });
        yield* send(observer, "Observe", live);
        const restorePin = yield* site.stage(restore, parties, live);
        expect((yield* site.approve(restorePin)).status).toBe(200);
        expect((yield* site.submit(operator, restorePin)).status).toBe(409);
        const snapshot = yield* site.snapshot;
        const staged = yield* decodeRecord(execution(snapshot, pin));
        const original = { ...site.first, generation: prior.generation };
        const order = {
          ...staged.order,
          instruction: { ...site.importOrder, original, expected: original },
          target: prior,
        };
        const history = { ...snapshot.storage };
        delete history["migration:executed-imports"];
        // Synthetic earlier Imports alongside the four signed executions.
        for (let i = 0; i < 61; i++) {
          const digest = i.toString(16).padStart(64, "0");
          history["handover:approval:" + digest] = { ...staged, order, digest };
          started["handover:approval:" + digest] =
            history["handover:approval:" + digest];
          history["handover:execution:" + digest] = {
            ...staged,
            digest,
            order,
          };
          started["handover:execution:" + digest] =
            history["handover:execution:" + digest];
          if (i === 0) yield* inspect(site, active, history, 409);
        }
        yield* site.loadSnapshot(history);
        ok(site.applied.plan.evidence);
        const rollback = yield* Schema.decodeEffect(Target)({
          ...site.applied,
          generation: live.generation,
          operation: "recover",
          plan: { ...site.applied.plan, id: site.applied.plan.evidence },
        });
        const post = (action: string) =>
          site.candidate.post(
            operator,
            { action, target: rollback },
            scope,
            "3",
          );
        expect((yield* post("Rollback")).status).toBe(409);
        const rules = yield* Effect.promise(() =>
          origin.head(scope + "/rules"),
        );
        const policy = yield* Schema.decodeUnknownEffect(FrozenPolicy)({
          rules: site.staffed,
          policyVersion: rules?.version,
          at: yield* Clock.currentTimeMillis,
        });
        // An unacknowledged Start under a pilot label needs independent
        // repair. Even exact evidence for the prior target cannot fix it.
        const open = yield* encode(started);
        expect(
          upgradeLegacyImport(
            open,
            scope,
            FrozenImportDigest.make(hash(open)),
            policy,
          ),
        ).toBeUndefined();
        const frozen = yield* encode(history);
        const digest = FrozenImportDigest.make(hash(frozen));
        expect(
          upgradeLegacyImport(frozen, scope, digest, policy),
        ).toBeUndefined();
        const convert = (stores: {
          origin: typeof origin;
          desired: typeof desired;
        }) => upgradeLegacyStaticImport(frozen, scope, digest, policy, stores);
        expect(yield* convert({ origin: desired, desired })).toBeUndefined();
        expect(yield* convert({ origin, desired: origin })).toBeUndefined();
        // A consistent provider and desired pair for a different operation
        // at this same generation cannot corroborate the journal.
        const other = {
          ...live,
          operation: Target.fields.operation.make("other"),
        };
        expect(yield* applyOrigin(desired, null, other, Effect.void)).toBe(
          "applied",
        );
        expect(yield* advance(origin, null, other, false, Effect.void)).toBe(
          "ready",
        );
        expect(
          yield* convert({ origin: desired, desired: origin }),
        ).toBeUndefined();
        const key = pointerKey(scope);
        const pointer = yield* Effect.promise(() => desired.get(key));
        ok(pointer);
        const body = yield* Effect.promise(() => pointer.text());
        yield* Effect.promise(() => desired.put(key, " ".repeat(4096) + body));
        expect(yield* convert({ origin, desired })).toBeUndefined();
        yield* Effect.promise(() => desired.put(key, body));
        const before = yield* site.snapshot;
        const upgraded = yield* convert({ origin, desired });
        ok(upgraded);
        expect(yield* site.snapshot).toEqual(before);
        expect(
          importedOperations(frozenStore(upgraded), scope)?.has(live.operation),
        ).toBe(true);
        yield* inspect(site, active, upgraded, 409);
        yield* host.restart;
        expect((yield* post("Rollback")).status).toBe(200);
        expect((yield* post("Deliver")).status).toBe(200);
        const recovered = yield* Schema.decodeUnknownEffect(Target)(
          (yield* site.snapshot).storage["applied"],
        );
        expect(recovered).toEqual({
          ...rollback,
          generation: Target.fields.generation.make(live.generation + 1),
        });
        expect(yield* matchesDesired(yield* host.bucket, recovered)).toBe(true);
        expect(
          yield* applyOrigin(yield* host.control, live, recovered, Effect.void),
        ).toBe("applied");
        expect(yield* readOrigin(yield* host.control, scope)).toEqual(
          recovered,
        );
      }),
    ),
  30000,
);
