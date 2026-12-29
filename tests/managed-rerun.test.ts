import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import type { DatabaseSync } from "node:sqlite";

import { type Brand, Effect, Schema } from "effect";

import { ManagedTestResult } from "../src/hosts/managed-results.ts";
import {
  ManagedRetry,
  type ManagedRun,
  finishManagedJUnit,
  finishManagedTest,
  reserveManagedTest,
  retryManagedTest,
} from "../src/hosts/managed-runs.ts";
import { common, pin, primary } from "./inputs-fixture.ts";
import { check, execution, setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

export type Contract<
  T extends Brand.Brand<"ManagedTimeoutDigest"> =
    typeof ManagedRetry.Type.digest,
> = T;

type Host = Parameters<typeof retryManagedTest>[1] &
  Parameters<typeof finishManagedJUnit>[1];
const host: Host = {
  current: Effect.succeed(setup),
  read: trees(),
  eligible: () => true,
  verifiedJUnit: () => true,
  authorizedRetry: (_setup, retry) => retry.operator === "user:operator",
  verifiedTimeout: () => false,
};
const head = "f".repeat(40);
const next = Effect.succeed({
  ...setup,
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
  registration: {
    pin: { ...pin, revision: head, changeId: "C-25" },
    contributions: [common, { ...primary, revision: head }],
  },
});
const entry = (db: DatabaseSync) =>
  db.prepare("SELECT entry FROM managed_tests").get()?.["entry"];
const job = Effect.fnUntraced(function* (
  db: DatabaseSync,
  current: Host = host,
) {
  const first = yield* reserveManagedTest(db, current);
  if (first.status !== "reserved")
    return yield* Effect.die("expected first reservation");
  const receipt = yield* Schema.decodeEffect(ManagedRetry)({
    run: first.run,
    execution,
    operator: "user:operator",
    reason: "timeout",
    worker: "stopped",
    durationMs: 60000,
    digest: "c".repeat(64),
  });
  const trusted: Host = {
    ...current,
    verifiedTimeout: (_setup, actual) =>
      Schema.toEquivalence(ManagedRetry)(actual, receipt),
  };
  return { receipt, trusted };
});

test.each([0, 1] as const)(
  "one timeout retry survives reopen and reuses verified JUnit exit %i",
  (exitCode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const { receipt, trusted, run } = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* open(file);
          const b = yield* open(file);
          const { receipt, trusted } = yield* job(a);
          expect(yield* Schema.encodeEffect(ManagedRetry)(receipt)).toEqual(
            receipt,
          );
          const results = yield* Effect.forEach(
            [a, b],
            (db) =>
              retryManagedTest(db, trusted, receipt).pipe(
                Effect.match({
                  onSuccess: ({ run }) => run,
                  onFailure: ({ phase }) => phase,
                }),
              ),
            { concurrency: 2 },
          );
          const run = results.find((item) => typeof item !== "string");
          if (!run) return yield* Effect.die("no replacement");
          expect(results).toContain("evidence");
          expect(run).toEqual({ ...receipt.run, id: run.id });
          expect(run.id).not.toBe(receipt.run.id);
          return { receipt, trusted, run };
        }),
      );
      const db = yield* open(file);
      const audit = yield* Schema.encodeEffect(
        Schema.fromJsonString(ManagedRetry),
      )(receipt);
      expect(entry(db)).toContain(audit);
      expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
      for (const request of [receipt, { ...receipt, run }])
        expect(
          (yield* Effect.flip(
            retryManagedTest(
              db,
              { ...trusted, verifiedTimeout: () => true },
              request,
            ),
          )).phase,
        ).toBe("evidence");
      const bytes = readFileSync(
        new URL(
          exitCode
            ? "./fixtures/junit-red.xml.raw"
            : "./fixtures/junit-green.xml.raw",
          import.meta.url,
        ),
      );
      const input = {
        exit: {
          run,
          execution,
          termination: "exited",
          exitCode,
          durationMs: 507,
        },
        path: check.report,
        bytes,
      };
      for (const bad of [
        { ...input, exit: { ...input.exit, run: receipt.run } },
        { ...input, bytes: undefined },
        { ...input, bytes: bytes.subarray(0, -1) },
      ])
        expect(
          (yield* Effect.flip(finishManagedJUnit(db, trusted, bad))).phase,
        ).toBe("evidence");
      const lostReport = { ...trusted, verifiedJUnit: () => false };
      for (const denied of [host, lostReport]) {
        expect(
          (yield* Effect.flip(finishManagedJUnit(db, denied, input))).phase,
        ).toBe("grant");
      }
      expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
      const result = yield* finishManagedJUnit(db, trusted, input);
      expect(yield* finishManagedJUnit(db, trusted, input)).toEqual(result);
      expect(entry(db)).toContain(audit);
      expect(
        (yield* Effect.flip(
          finishManagedJUnit(db, trusted, {
            ...input,
            exit: { ...input.exit, run: receipt.run },
          }),
        )).phase,
      ).toBe("evidence");
      const reopened = yield* open(file);
      let active = true;
      let lookups = 0;
      const revoked = {
        ...trusted,
        eligible: () => active,
        verifiedTimeout: () => {
          active = false;
          return true;
        },
        verifiedJUnit: () => {
          lookups++;
          active = false;
          return true;
        },
      };
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, revoked))).phase,
      ).toBe("grant");
      expect(lookups).toBe(0);
      expect(active).toBe(false);
      active = true;
      const late = { ...input, exit: { ...input.exit, run: receipt.run } };
      expect(
        (yield* Effect.flip(finishManagedJUnit(reopened, revoked, late))).phase,
      ).toBe("grant");
      expect(lookups).toBe(1);
      expect(active).toBe(false);
      for (const denied of [host, lostReport])
        expect(
          (yield* Effect.flip(reserveManagedTest(reopened, denied))).phase,
        ).toBe("grant");
      expect(
        yield* reserveManagedTest(reopened, { ...trusted, current: next }),
      ).toMatchObject({
        status: "reused",
        result: exitCode ? "failed" : "passed",
        origin: result,
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("elapsed time, caller assertions, lost access and plan drift leave the first job intact", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const { receipt, trusted } = yield* job(db);
    const before = entry(db);
    for (const patch of [
      { reason: "failed" },
      { worker: "unknown" },
      { operator: "anonymous" },
      { digest: "bad" },
      { durationMs: 0 },
      { verified: true },
      { run: { ...receipt.run, id: "70000000-0000-4000-8000-000000000001" } },
    ])
      expect(
        (yield* Effect.flip(
          retryManagedTest(db, trusted, { ...receipt, ...patch }),
        )).phase,
      ).toBe("evidence");
    for (const current of [
      next,
      Effect.succeed({ ...setup, serviceId: "other" }),
      Effect.succeed({
        ...setup,
        execution: { ...execution, trustDigest: "d".repeat(64) },
      }),
    ])
      expect(
        (yield* Effect.flip(
          retryManagedTest(db, { ...trusted, current }, receipt),
        )).phase,
      ).toBe("evidence");
    for (const patch of [
      { operator: "user:other" },
      { durationMs: 60001 },
      { digest: "f".repeat(64) },
      { execution: { ...execution, runnerDigest: "f".repeat(64) } },
    ])
      expect(
        (yield* Effect.flip(
          retryManagedTest(db, trusted, { ...receipt, ...patch }),
        )).phase,
      ).toBe("grant");
    const { verifiedJUnit: _absent, ...missing } = trusted;
    for (const denied of [
      host,
      missing,
      { ...trusted, eligible: () => false },
      { ...trusted, authorizedRetry: () => false },
    ])
      expect(
        (yield* Effect.flip(retryManagedTest(db, denied, receipt))).phase,
      ).toBe("grant");
    for (const check of ["authorizedRetry", "eligible"] as const) {
      let current = true;
      const revoked = {
        ...trusted,
        [check]: () => current,
        verifiedTimeout: () => {
          current = false;
          return true;
        },
      };
      expect(
        (yield* Effect.flip(retryManagedTest(db, revoked, receipt))).phase,
      ).toBe("grant");
    }
    expect(
      (yield* Effect.flip(
        retryManagedTest(
          db,
          {
            ...trusted,
            verifiedTimeout: () => {
              throw new Error("offline");
            },
          },
          receipt,
        ),
      )).phase,
    ).toBe("store");
    expect(entry(db)).toBe(before);
  }).pipe(Effect.scoped, Effect.runPromise));

const command: Host = {
  ...host,
  current: Effect.succeed({
    ...setup,
    catalog: {
      ...setup.catalog,
      test: { required: true, approved: [{ command: "unit", report: null }] },
    },
  }),
};
const report = (run: typeof ManagedRun.Type, result: "passed" | "failed") => ({
  run,
  result: ManagedTestResult.make({
    key: run.key,
    head: run.pin.revision,
    result,
    durationMs: ManagedTestResult.fields.durationMs.make(507),
  }),
});

test.each(["passed", "failed"] as const)(
  "a competing %s completion cannot be retried",
  (outcome) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const writer = yield* open(file);
      const { receipt, trusted } = yield* job(db, command);
      const completed = report(receipt.run, outcome);
      const bytes = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(completed);
      // Commit the original result from a competing connection after the
      // pending read, just before the retry's conditional write.
      const race = {
        ...trusted,
        verifiedTimeout: () => {
          writer.prepare("UPDATE managed_tests SET entry=?").run(bytes);
          return true;
        },
      };
      for (const current of [race, trusted])
        expect(
          (yield* Effect.flip(retryManagedTest(db, current, receipt))).phase,
        ).toBe("evidence");
      expect(yield* reserveManagedTest(db, trusted)).toMatchObject({
        status: "reused",
        origin: completed.result,
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("a late original summary cannot complete the command-only replacement", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const { receipt, trusted } = yield* job(db, command);
    const { run } = yield* retryManagedTest(db, trusted, receipt);
    expect(
      (yield* Effect.flip(
        finishManagedTest(db, trusted, report(receipt.run, "passed")),
      )).phase,
    ).toBe("evidence");
    const completed = report(run, "failed");
    expect(yield* finishManagedTest(db, trusted, completed)).toEqual(
      completed.result,
    );
    expect(yield* reserveManagedTest(db, trusted)).toMatchObject({
      status: "reused",
      result: "failed",
    });
  }).pipe(Effect.scoped, Effect.runPromise));

test("a contradictory or unauthenticated retry receipt blocks the reopened row", () =>
  Effect.gen(function* () {
    const file = yield* database;
    const db = yield* open(file);
    const { receipt, trusted } = yield* job(db, command);
    const { run } = yield* retryManagedTest(db, trusted, receipt);
    const reopened = yield* open(file);
    for (const [retry, phase] of [
      [{ ...receipt, run }, "store"],
      [
        {
          ...receipt,
          run: { ...receipt.run, pin: { ...run.pin, changeId: "C-25" } },
        },
        "store",
      ],
      [{ ...receipt, operator: "user:other" }, "grant"],
      [{ ...receipt, digest: "d".repeat(64) }, "grant"],
    ] as const) {
      const bytes = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({ run, result: null, retry });
      db.prepare("UPDATE managed_tests SET entry=?").run(bytes);
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, trusted))).phase,
      ).toBe(phase);
      expect(
        (yield* Effect.flip(
          finishManagedTest(reopened, trusted, report(run, "passed")),
        )).phase,
      ).toBe(phase);
      expect(entry(reopened)).toBe(bytes);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("a second retry that wins between read and replacement keeps sole ownership", () =>
  Effect.gen(function* () {
    const file = yield* database;
    const db = yield* open(file);
    const other = yield* open(file);
    const { receipt, trusted } = yield* job(db, command);
    const compete = Effect.runSyncWith(yield* Effect.context<never>());
    let winner: typeof ManagedRun.Type | undefined;
    const race = {
      ...trusted,
      verifiedTimeout: () => {
        winner = compete(retryManagedTest(other, trusted, receipt)).run;
        return true;
      },
    };
    expect(
      (yield* Effect.flip(retryManagedTest(db, race, receipt))).phase,
    ).toBe("evidence");
    if (!winner) return yield* Effect.die("Missing replacement");
    expect(entry(db)).toContain(winner.id);
    expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
    let active = true;
    const revoked = {
      ...trusted,
      eligible: () => active,
      verifiedTimeout: () => {
        active = false;
        return true;
      },
    };
    const completed = report(winner, "passed");
    expect(
      (yield* Effect.flip(finishManagedTest(db, revoked, completed))).phase,
    ).toBe("grant");
    expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
    expect(yield* finishManagedTest(other, trusted, completed)).toEqual(
      completed.result,
    );
    active = true;
    expect((yield* Effect.flip(reserveManagedTest(db, revoked))).phase).toBe(
      "grant",
    );
    expect((yield* reserveManagedTest(db, trusted)).status).toBe("reused");
  }).pipe(Effect.scoped, Effect.runPromise));
