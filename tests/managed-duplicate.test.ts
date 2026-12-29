import { expect, test } from "bun:test";

import { type Brand, Cause, Effect, Exit, Schema } from "effect";

import {
  checkManagedDuplicate,
  ManagedTriggerComparison,
  ManagedTriggerHost,
} from "../src/hosts/managed-duplicate.ts";
import {
  ManagedTestResult,
  prepareManagedPlan,
} from "../src/hosts/managed-results.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { common, pin, primary, script, source } from "./inputs-fixture.ts";
import { execution, service, setup, trees, web } from "./managed-fixture.ts";

type Host = typeof ManagedTriggerHost.Service;
type Advice = Effect.Success<typeof checkManagedDuplicate>;
type HasDuration<T extends Brand.Brand<"ManagedTestDurationMs">> = T;
export type DurationContract = HasDuration<
  Extract<
    Extract<Advice, { status: "duplicate" }>["cost"],
    { status: "measured" }
  >["durationMs"]
>;

const head = "e".repeat(40);
const next = { ...source, ref: "refs/heads/integration" };
const proposed = {
  ...setup,
  registration: {
    pin: { ...pin, source: next, revision: head },
    contributions: [
      common,
      { ...primary, source: next, revision: head },
    ] as const,
  },
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
};
const pair = {
  active: setup,
  proposed,
  measurement: null,
} satisfies typeof ManagedTriggerComparison.Encoded;
const compare = (selection: unknown, overrides: Partial<Host> = {}) =>
  checkManagedDuplicate.pipe(
    Effect.provideService(
      ManagedTriggerHost,
      ManagedTriggerHost.of({
        current: Effect.succeed(selection),
        read: trees(),
        authorized: () => true,
        confirmed: () => true,
        verifiedRun: () => true,
        ...overrides,
      }),
    ),
  );

const sample = Effect.gen(function* () {
  const planned = yield* prepareManagedPlan({
    current: Effect.succeed(setup),
    read: trees(),
  });
  if (planned.status !== "needed")
    return yield* Effect.die("expected a planned test");
  const { key } = planned;
  return {
    run: { id: "00000000-0000-4000-8000-000000000001", key, pin },
    execution,
    result: { key, head: pin.revision, result: "failed", durationMs: 456 },
  } satisfies NonNullable<typeof ManagedTriggerComparison.Encoded.measurement>;
});

test("matching triggers disclose only a verified historical duration, including a failed run", () =>
  Effect.gen(function* () {
    const measurement = yield* sample;
    const match = {
      advisory: true,
      status: "duplicate",
      reason: "matching-inputs",
    } as const;
    expect(yield* compare(pair)).toEqual({
      ...match,
      cost: { status: "unknown" },
    });
    for (const durationMs of [0, 456]) {
      const current = {
        ...pair,
        measurement: {
          ...measurement,
          result: { ...measurement.result, durationMs },
        },
      };
      const decoded = yield* Schema.decodeEffect(ManagedTriggerComparison)(
        current,
      );
      expect<unknown>(
        yield* Schema.encodeEffect(ManagedTriggerComparison)(decoded),
      ).toEqual(current);
      const result = yield* compare(current, {
        verifiedRun: ({ run, result }) =>
          run.id === decoded.measurement?.run.id &&
          result.durationMs === decoded.measurement?.result.durationMs,
      });
      expect(result).toEqual({
        ...match,
        cost: {
          status: "measured",
          durationMs: ManagedTestResult.fields.durationMs.make(durationMs),
        },
      });
    }
  }).pipe(Effect.runPromise));

test("changed execution, registration or selected tree prevents a duplicate warning", () =>
  Effect.gen(function* () {
    const different = {
      advisory: true,
      status: "different",
      reason: "changed-inputs",
    } as const;
    for (const key of [
      "commandDigest",
      "runnerDigest",
      "toolchainDigest",
      "policyDigest",
      "trustDigest",
    ]) {
      expect(
        yield* compare({
          ...pair,
          proposed: {
            ...proposed,
            execution: { ...execution, [key]: "f".repeat(64) },
          },
        }),
      ).toEqual(different);
    }
    const registration = proposed.registration;
    expect(
      yield* compare({
        ...pair,
        proposed: {
          ...proposed,
          registration: {
            ...registration,
            contributions: [
              {
                ...common,
                source: { ...common.source, repositoryId: "other-contracts" },
              },
              registration.contributions[1],
            ],
          },
        },
      }),
    ).toEqual(different);
    for (const path of [
      "apps/web/test.ts",
      "shared/styles/base.css",
      "bun.lock",
    ]) {
      const updated = trees({ ...web, [path]: script });
      const read: Host["read"] = (input) =>
        input.source.ref === next.ref ? updated(input) : trees()(input);
      expect(yield* compare(pair, { read })).toEqual(different);
    }
  }).pipe(Effect.runPromise));

test("foreign services, sources and selections are refused before reading source trees", () =>
  Effect.gen(function* () {
    for (const patch of [
      { serviceId: "sibling" },
      { installationId: "other" },
      ...[
        { candidateId: "other" },
        { generation: pin.generation + 1 },
        { scope: { ...pin.scope, projectId: "other" } },
        { source: { ...next, repositoryId: "foreign" } },
        { source: { ...next, connectionId: "other" } },
        { source: { ...next, provider: "github" } },
      ].map((change) => ({
        registration: {
          ...proposed.registration,
          pin: { ...proposed.registration.pin, ...change },
        },
      })),
    ]) {
      let reads = 0;
      const failure = yield* Effect.flip(
        compare(
          { ...pair, proposed: { ...proposed, ...patch } },
          {
            read: (input) => {
              reads++;
              return trees()(input);
            },
          },
        ),
      );
      expect(failure.phase).toBe("changed");
      expect(reads).toBe(0);
    }
  }).pipe(Effect.runPromise));

test("enabled triggers can overlap for the same event even when either recipe is held", () =>
  Effect.gen(function* () {
    const active = { id: "original", enabled: true, event: "selection" };
    const additional = { ...active, id: "additional" };
    const same = Schema.toEquivalence(ManagedTriggerComparison);
    const measurement = yield* sample;
    for (const side of ["proposed", "active"] as const) {
      const { execution: _, ...selected } = pair[side];
      const review = {
        ...selected,
        catalog: { ...selected.catalog, images: [] },
      };
      const skipped = {
        ...selected,
        discovery: {
          ...selected.discovery,
          services: [{ ...service, setup: { ...service.setup, test: null } }],
        },
        catalog: {
          ...selected.catalog,
          test: { required: false, approved: [] },
        },
      };
      for (const [reason, value] of [
        ["review", review],
        ["skipped", skipped],
      ] as const) {
        const current =
          side === "proposed"
            ? { ...pair, proposed: value, measurement }
            : { ...pair, active: value };
        const expected = yield* Schema.decodeEffect(ManagedTriggerComparison)(
          current,
        );
        let verifications = 0;
        const check = (trigger: typeof active) =>
          compare(current, {
            authorized: (selection) => same(selection, expected),
            confirmed: (selection) =>
              same(selection, expected) &&
              active.enabled &&
              trigger.enabled &&
              active.id !== trigger.id &&
              active.event === trigger.event,
            verifiedRun: () => {
              verifications++;
              return true;
            },
          });
        expect(yield* check(additional)).toEqual({
          advisory: true,
          status: "held",
          side,
          reason,
        });
        expect(verifications).toBe(0);
        for (const excluded of [
          active,
          { ...additional, enabled: false },
          { ...additional, event: "release" },
        ]) {
          expect((yield* Effect.flip(check(excluded))).phase).toBe("grant");
        }
      }
    }
  }).pipe(Effect.runPromise));

const unknownCost = {
  advisory: true,
  status: "duplicate",
  reason: "matching-inputs",
  cost: { status: "unknown" },
} as const;

test("stale or ineligible measurements leave the confirmed duplicate with unknown cost", () =>
  Effect.gen(function* () {
    const measurement = yield* sample;
    const { result, run } = measurement;
    const key = { ...run.key, fingerprint: "a".repeat(64) };
    for (const patch of [
      { execution: { ...execution, runnerDigest: "a".repeat(64) } },
      { run: { ...run, pin: proposed.registration.pin } },
      { run: { ...run, key } },
      { result: { ...result, key } },
      { result: { ...result, head } },
      {
        run: { ...run, pin: proposed.registration.pin },
        result: { ...result, head },
      },
      { run: { ...run, key }, result: { ...result, key } },
    ]) {
      expect(
        yield* compare({ ...pair, measurement: { ...measurement, ...patch } }),
      ).toEqual(unknownCost);
    }
  }).pipe(Effect.runPromise));

test("an invalid private snapshot or unconfirmed trigger still refuses the comparison", () =>
  Effect.gen(function* () {
    const measurement = yield* sample;
    const { result } = measurement;
    for (const patch of [
      { result: { ...result, durationMs: -1 } },
      { result: { ...result, durationMs: Number.MAX_SAFE_INTEGER + 1 } },
      { private: "runner-secret" },
    ]) {
      const failure = yield* Effect.flip(
        compare({ ...pair, measurement: { ...measurement, ...patch } }),
      );
      expect(failure.phase).toBe("changed");
      expect(failure.message).not.toContain("runner-secret");
    }
    expect(
      (yield* Effect.flip(
        compare({ ...pair, measurement }, { confirmed: () => false }),
      )).phase,
    ).toBe("grant");
  }).pipe(Effect.runPromise));

test("permissions and independent evidence must hold across each read through delivery", () =>
  Effect.gen(function* () {
    for (const [at, expectedReads] of [
      ["initial", 0],
      ["tree", 1],
      ["snapshot", 4],
      ["defect", 0],
      ["refused", 0],
      ["withdrawn", 4],
    ] as const) {
      let granted = at !== "initial";
      let snapshots = 0;
      let reads = 0;
      const failure = yield* Effect.flip(
        compare(pair, {
          current: Effect.sync(() => {
            if (++snapshots === 2 && at === "snapshot") granted = false;
            return pair;
          }),
          authorized() {
            if (at === "defect") throw new Error("runner-secret");
            return granted;
          },
          confirmed: () =>
            at !== "refused" && (at !== "withdrawn" || snapshots < 2),
          read(input) {
            reads++;
            if (at === "tree") granted = false;
            return trees()(input);
          },
        }),
      );
      expect(failure.phase).toBe("grant");
      expect(failure.message).not.toContain("runner-secret");
      expect(reads).toBe(expectedReads);
    }
  }).pipe(Effect.runPromise));

test("a changed trigger, private measurement or unavailable snapshot prevents a stale comparison", () =>
  Effect.gen(function* () {
    const measurement = yield* sample;
    const snapshots: Host["current"][] = [
      Effect.succeed({ ...pair, proposed: setup }),
      Effect.succeed({ ...pair, active: proposed }),
      Effect.succeed({ ...pair, measurement }),
      Effect.fail(PlanError.make({ phase: "store" })),
    ];
    for (const latest of snapshots) {
      let reads = 0;
      const failure = yield* Effect.flip(
        compare(pair, {
          current: Effect.suspend(() =>
            ++reads === 1 ? Effect.succeed(pair) : latest,
          ),
        }),
      );
      expect(failure.phase).toBe("changed");
      expect(reads).toBe(2);
    }
  }).pipe(Effect.runPromise));

test("the selected recipe and execution must agree before comparing work", () =>
  Effect.gen(function* () {
    for (const side of ["proposed", "active"] as const) {
      const { execution: _, ...selected } = pair[side];
      for (const invalid of [
        selected,
        { ...selected, execution: { ...execution, command: "other" } },
      ]) {
        const failure = yield* Effect.flip(
          compare({ ...pair, [side]: invalid }),
        );
        expect(failure.phase).toBe("mismatch");
      }
    }
    const test = proposed.catalog.test;
    for (const change of [
      { required: false },
      { approved: [{ command: "unit", report: "reports/other.xml" }] },
    ]) {
      const catalog = { ...proposed.catalog, test: { ...test, ...change } };
      expect(
        yield* compare({ ...pair, proposed: { ...proposed, catalog } }),
      ).toEqual({
        advisory: true,
        status: "different",
        reason: "changed-inputs",
      });
    }
  }).pipe(Effect.runPromise));

test("unavailable source data cannot disclose private error details or establish duplication", () =>
  Effect.gen(function* () {
    const privateError = Object.assign(PlanError.make({ phase: "tree" }), {
      detail: "tree-secret",
    });
    const refused = yield* Effect.flip(
      compare(pair, {
        read: () => Effect.fail(privateError),
      }),
    );
    expect(refused.phase).toBe("tree");
    expect(refused).not.toHaveProperty("detail");
    const defect = yield* Effect.flip(
      compare(pair, {
        read: () => Effect.die("tree-secret"),
      }),
    );
    expect(defect.phase).toBe("evidence");
    expect(defect.message).not.toContain("tree-secret");
    const interrupted = yield* Effect.exit(
      compare(pair, { read: () => Effect.interrupt }),
    );
    expect(
      Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause),
    ).toBe(true);
  }).pipe(Effect.runPromise));

test("identical setups need independent confirmation that both triggers would coexist", () =>
  Effect.gen(function* () {
    const identical = { ...pair, proposed: setup };
    const refusal = yield* Effect.flip(
      compare(identical, { confirmed: () => false }),
    );
    expect(refusal.phase).toBe("grant");
    expect(yield* compare(identical)).toEqual(unknownCost);
  }).pipe(Effect.runPromise));

test("a valid run from another trigger with identical inputs cannot supply a duration", () =>
  Effect.gen(function* () {
    const measurement = yield* sample;
    const activeRunId = "00000000-0000-4000-8000-000000000002";
    const identical = { ...pair, proposed: setup, measurement };
    expect(
      yield* compare(identical, {
        verifiedRun: ({ run }) => run.id === activeRunId,
      }),
    ).toEqual(unknownCost);
    expect(
      yield* compare(identical, {
        verifiedRun: () => {
          throw new Error("runner-secret");
        },
      }),
    ).toEqual(unknownCost);
    let reads = 0;
    expect(
      yield* compare(identical, {
        current: Effect.sync(() => {
          reads++;
          return identical;
        }),
        verifiedRun: () => reads < 2,
      }),
    ).toEqual(unknownCost);
    for (const verified of [false, true]) {
      let granted = true;
      const denied = yield* Effect.flip(
        compare(identical, {
          authorized: () => granted,
          verifiedRun: () => {
            granted = false;
            return verified;
          },
        }),
      );
      expect(denied.phase).toBe("grant");
    }
  }).pipe(Effect.runPromise));
