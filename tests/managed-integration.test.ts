import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { planIntegratedTest } from "../src/hosts/managed-integration.ts";
import {
  ManagedTestResult,
  ManagedTestSetup,
} from "../src/hosts/managed-results.ts";
import {
  ManagedRun,
  finishManagedTest,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { common, pin, primary, script } from "./inputs-fixture.ts";
import { service, setup, trees, web } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

const head = "e".repeat(40);
const source = { ...pin.source, ref: "refs/heads/main" };
const integrate = (head: string) => ({
  ...setup,
  registration: {
    pin: { ...pin, source, revision: head },
    contributions: [common, { ...primary, source, revision: head }],
  },
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
});
const integrated = integrate(head);
const pair = { preview: setup, integrated };
type Host = Parameters<typeof planIntegratedTest>[0];
const read: Host["read"] = (input) => trees()(input);
const host: Host = {
  current: Effect.succeed(pair),
  read,
  authorized: () => true,
};
const plan = (files: typeof web, revision = head) =>
  planIntegratedTest({
    ...host,
    current: Effect.succeed({
      preview: setup,
      integrated: integrate(revision),
    }),
    read: (input) =>
      trees(input.source.ref === source.ref ? files : web)(input),
  });

test("replan only services whose selected test inputs changed at integration", () =>
  Effect.gen(function* () {
    const original = yield* plan(web);
    expect(original.status).toBe("matching-inputs");
    expect(
      yield* plan({ ...web, "apps/other/task": script }, "1".repeat(40)),
    ).toMatchObject({ status: "matching-inputs" });
    for (const [index, path] of [
      "apps/web/test.ts",
      "shared/styles/base.css",
      "bun.lock",
    ].entries()) {
      const changed = yield* plan(
        { ...web, [path]: script },
        String(index + 2).repeat(40),
      );
      expect(changed).toMatchObject({
        status: "replan",
        reason: "changed-inputs",
      });
      if (changed.status === "replan" && "previous" in changed)
        expect(changed.previous.fingerprint).not.toBe(changed.next.fingerprint);
    }
    for (const key of Object.keys(setup.execution).filter((k) =>
      k.endsWith("Digest"),
    )) {
      const next = {
        ...integrated,
        execution: { ...integrated.execution, [key]: "f".repeat(64) },
      };
      expect(
        yield* planIntegratedTest({
          ...host,
          current: Effect.succeed({ ...pair, integrated: next }),
        }),
      ).toMatchObject({ status: "replan", reason: "changed-inputs" });
    }
  }).pipe(Effect.runPromise));

test("an unrelated service, different selection or stale approval cannot substitute a plan", () =>
  Effect.gen(function* () {
    for (const patch of [
      { installationId: "other" },
      { serviceId: "other" },
      ...[
        { version: 2 },
        { root: "apps/other" },
        { scope: { ...pin.scope, projectId: "foreign" } },
        { proposalDigest: "a".repeat(64) },
        { candidateId: "other" },
        { generation: 2 },
        { source: { ...source, repositoryId: "foreign" } },
      ].map((row) => ({
        registration: {
          ...integrated.registration,
          pin: { ...integrated.registration.pin, ...row },
        },
      })),
    ]) {
      const failure = yield* Effect.flip(
        planIntegratedTest({
          ...host,
          current: Effect.succeed({
            ...pair,
            integrated: { ...integrated, ...patch },
          }),
          read: () => Effect.die("unexpected tree read"),
        }),
      );
      expect(failure.phase).toBe("changed");
    }
    let reads = 0;
    expect(
      (yield* Effect.flip(
        planIntegratedTest({
          ...host,
          current: Effect.sync(() =>
            ++reads === 1 ? pair : { preview: setup, integrated: setup },
          ),
        }),
      )).phase,
    ).toBe("changed");
    reads = 0;
    expect(
      (yield* Effect.flip(
        planIntegratedTest({
          ...host,
          current: Effect.sync(() => {
            reads++;
            return pair;
          }),
          authorized: () => reads < 2,
        }),
      )).phase,
    ).toBe("grant");
    expect(reads).toBe(2);
    expect(
      (yield* Effect.flip(
        planIntegratedTest({
          ...host,
          authorized: () => {
            throw new Error("operator unavailable");
          },
        }),
      )).phase,
    ).toBe("grant");
    for (const phase of [1, 2, 3]) {
      let checks = 0;
      expect(
        (yield* Effect.flip(
          planIntegratedTest({ ...host, authorized: () => ++checks !== phase }),
        )).phase,
      ).toBe("grant");
    }
  }).pipe(Effect.runPromise));

test("no test and missing setup cannot turn into matching evidence", () =>
  Effect.gen(function* () {
    const review = {
      ...integrated,
      catalog: { ...integrated.catalog, images: [] },
    };
    const skipped = {
      ...integrated,
      discovery: {
        ...integrated.discovery,
        services: [{ ...service, setup: { ...service.setup, test: null } }],
      },
      catalog: {
        ...integrated.catalog,
        test: { required: false, approved: [] },
      },
    };
    for (const [next, reason] of [
      [review, "review"],
      [skipped, "skipped"],
    ] as const) {
      const held = yield* planIntegratedTest({
        ...host,
        current: Effect.succeed({ ...pair, integrated: next }),
      });
      expect(held).toMatchObject({ status: "held", reason });
      expect(held).not.toHaveProperty("next");
      expect(
        yield* planIntegratedTest({
          ...host,
          current: Effect.succeed({ preview: next, integrated }),
        }),
      ).toMatchObject({ status: "replan", reason: "no-preview-test" });
    }
  }).pipe(Effect.runPromise));

test.each(["passed", "failed"] as const)(
  "integration reuses one %s run and reserves changed inputs only once",
  (outcome) =>
    Effect.gen(function* () {
      const exit = {
        test: { required: true, approved: [{ command: "unit", report: null }] },
      };
      const preview = { ...setup, catalog: { ...setup.catalog, ...exit } };
      const merge = (revision: string) => {
        const candidate = integrate(revision);
        return { ...candidate, catalog: { ...candidate.catalog, ...exit } };
      };
      const lockChange = "f".repeat(40);
      const db = yield* open(yield* database);
      const writer = {
        current: Effect.succeed(preview),
        read,
        eligible: () => true,
      };
      const first = yield* reserveManagedTest(db, writer);
      if (first.status !== "reserved")
        return yield* Effect.die("Missing preview");
      const { run } = first;
      const receipt = yield* Schema.decodeEffect(ManagedTestResult)({
        key: run.key,
        head: pin.revision,
        result: outcome,
        durationMs: 100,
      });
      yield* finishManagedTest(db, writer, { run, result: receipt });
      const sameRun = Schema.toEquivalence(ManagedRun);
      const sameReceipt = Schema.toEquivalence(ManagedTestResult);
      const sameSetup = Schema.toEquivalence(ManagedTestSetup);
      const decode = Schema.decodeUnknownEffect(ManagedTestSetup);
      const unchanged = yield* decode(merge(head));
      const rebuilt = yield* decode(merge(lockChange));
      const sourceRead: Host["read"] = (input) =>
        trees(
          input.source.repositoryId === pin.source.repositoryId &&
            input.revision === lockChange
            ? { ...web, "bun.lock": script }
            : web,
        )(input);
      const original = yield* Schema.decodeEffect(ManagedTestSetup)(preview);
      for (const expected of ["reused", "reserved", "waiting"] as const) {
        const changed = expected !== "reused";
        const approved = changed ? rebuilt : unchanged;
        const next = merge(changed ? lockChange : head);
        let livePreview = original;
        let liveMapping = { from: original, to: approved };
        let previewAllowed = true;
        let mapped = true;
        const currentPair = () =>
          previewAllowed &&
          mapped &&
          sameSetup(livePreview, original) &&
          sameSetup(liveMapping.from, original) &&
          sameSetup(liveMapping.to, approved);
        const selection = yield* planIntegratedTest({
          authorized: (pair) =>
            currentPair() &&
            sameSetup(original, pair.preview) &&
            sameSetup(approved, pair.integrated),
          current: Effect.succeed({ preview, integrated: next }),
          read: sourceRead,
        });
        if (selection.status === "held")
          return yield* Effect.die("Test was not planned");
        expect(selection.status).toBe(changed ? "replan" : "matching-inputs");
        let reads = 0;
        const reserve = (current: unknown, store = db) =>
          reserveManagedTest(store, {
            current: Effect.succeed(current),
            read: (input) =>
              Effect.gen(function* () {
                const selected = yield* decode(current).pipe(
                  Effect.mapError(() => PlanError.make({ phase: "grant" })),
                );
                const allowed = () =>
                  currentPair() && sameSetup(selected, approved);
                if (!allowed())
                  return yield* PlanError.make({ phase: "grant" });
                ++reads;
                const files = yield* sourceRead(input);
                if (!allowed())
                  return yield* PlanError.make({ phase: "grant" });
                return files;
              }),
            eligible: (selected, entry) =>
              currentPair() &&
              sameSetup(approved, selected) &&
              entry.run.key.fingerprint === selection.next.fingerprint &&
              (changed
                ? entry.action === "reserve" || entry.action === "wait"
                : entry.action === "reuse" &&
                  sameRun(entry.run, run) &&
                  sameReceipt(entry.result, receipt)),
          });
        previewAllowed = false;
        expect((yield* Effect.flip(reserve(next))).phase).toBe("grant");
        previewAllowed = true;
        mapped = false;
        expect((yield* Effect.flip(reserve(next))).phase).toBe("grant");
        mapped = true;
        livePreview = yield* decode({
          ...preview,
          registration: {
            ...preview.registration,
            pin: { ...pin, generation: 2 },
          },
        });
        expect((yield* Effect.flip(reserve(next))).phase).toBe("grant");
        livePreview = original;
        liveMapping = { from: original, to: changed ? unchanged : rebuilt };
        expect((yield* Effect.flip(reserve(next))).phase).toBe("grant");
        liveMapping = { from: original, to: approved };
        expect(reads).toBe(0);
        if (!changed) {
          const missing = yield* open(yield* database);
          expect((yield* Effect.flip(reserve(next, missing))).phase).toBe(
            "grant",
          );
          expect(
            missing.prepare("SELECT fingerprint FROM managed_tests").all(),
          ).toHaveLength(0);
          expect((yield* reserveManagedTest(missing, writer)).status).toBe(
            "reserved",
          );
          expect((yield* Effect.flip(reserve(next, missing))).phase).toBe(
            "grant",
          );
          expect(
            (yield* Effect.flip(
              reserve({
                ...next,
                registration: {
                  ...next.registration,
                  pin: { ...next.registration.pin, generation: 2 },
                },
              }),
            )).phase,
          ).toBe("grant");
        }
        const before = reads;
        const result = yield* reserve(next);
        expect(reads - before).toBe(2);
        expect(result.status).toBe(expected);
        if (!changed)
          expect(result).toMatchObject({ status: "reused", result: outcome });
      }
      expect(
        db.prepare("SELECT fingerprint FROM managed_tests").all(),
      ).toHaveLength(2);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("revoking access during a repository read stops the next read and withholds the plan", () =>
  Effect.gen(function* () {
    for (const stop of [1, 2, 3, 4]) {
      let count = 0;
      const result = yield* Effect.flip(
        planIntegratedTest({
          ...host,
          read: (input) => {
            count++;
            return read(input);
          },
          authorized: () => count < stop,
        }),
      );
      expect(result.phase).toBe("grant");
      expect(count).toBe(stop);
    }
  }).pipe(Effect.runPromise));
