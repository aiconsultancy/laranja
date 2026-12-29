import { expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

import { type Brand, Effect, Option, Schema } from "effect";

import { ManagedTestResult } from "../src/hosts/managed-results.ts";
import {
  ManagedRun,
  finishManagedTest,
  initializeManagedRuns,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { pin, primary, common } from "./inputs-fixture.ts";
import { setup, trees } from "./managed-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = Has<"ManagedRunId", typeof ManagedRun.Type.id>;
type Host = Parameters<typeof reserveManagedTest>[1];
const host: Host = {
  current: Effect.succeed(setup),
  read: trees(),
  eligible: () => true,
};
const denied: Host = { ...host, eligible: () => false };
const nextHead = "f".repeat(40);
const next: Host = {
  ...host,
  current: Effect.succeed({
    ...setup,
    catalog: { ...setup.catalog, head: nextHead },
    discovery: { ...setup.discovery, head: nextHead },
    registration: {
      pin: { ...pin, revision: nextHead, changeId: "C-25" },
      contributions: [common, { ...primary, revision: nextHead }],
    },
  }),
};

const open = (path: string) =>
  Effect.acquireRelease(
    Effect.sync(() => new DatabaseSync(path)),
    (db) => Effect.sync(() => db.close()),
  ).pipe(
    Effect.tap((db) =>
      Effect.sync(() =>
        db.exec(
          "PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON",
        ),
      ),
    ),
  );
const database = Effect.gen(function* () {
  const root = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "laranja-managed-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  const path = join(root, "tests.sqlite");
  yield* open(path).pipe(Effect.flatMap(initializeManagedRuns), Effect.scoped);
  return path;
});
const reportFor = (
  run: typeof ManagedRun.Type,
  result: "passed" | "failed",
) => ({
  run,
  result: {
    key: run.key,
    head: run.pin.revision,
    result,
    durationMs: ManagedTestResult.fields.durationMs.make(507),
  },
});

test.each(["passed", "failed"] as const)(
  "one owner across connections, reopen and head change (%s)",
  (outcome) =>
    Effect.gen(function* () {
      const path = yield* database;
      const run = yield* Effect.scoped(
        Effect.gen(function* () {
          const a = yield* open(path);
          const b = yield* open(path);
          const results = yield* Effect.all(
            [reserveManagedTest(a, host), reserveManagedTest(b, host)],
            { concurrency: 2 },
          );
          expect(results.map((x) => x.status).sort()).toEqual([
            "reserved",
            "waiting",
          ]);
          const winner = results.find((x) => x.status === "reserved");
          if (winner?.status !== "reserved")
            return yield* Effect.die("no managed job");
          expect(yield* Schema.encodeEffect(ManagedRun)(winner.run)).toEqual(
            winner.run,
          );
          return winner.run;
        }),
      );
      const db = yield* open(path);
      const report = reportFor(run, outcome);
      for (const current of [host, next]) {
        const pending = yield* reserveManagedTest(db, current);
        expect(pending.status).toBe("waiting");
        expect(pending).not.toHaveProperty("run");
      }
      expect(
        (yield* Effect.flip(finishManagedTest(db, next, report))).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(finishManagedTest(db, denied, report))).phase,
      ).toBe("grant");
      for (const bad of [
        { ...report, run: { ...run, id: "invalid" } },
        {
          ...report,
          run: { ...run, id: "70000000-0000-4000-8000-000000000001" },
        },
        { ...report, run: { ...run, pin: { ...run.pin, version: 2 } } },
        { ...report, result: { ...report.result, head: nextHead } },
        { ...report, result: { ...report.result, durationMs: -1 } },
        { ...report, result: { ...report.result, result: "skipped" } },
        { ...report, verified: true },
      ])
        expect(
          (yield* Effect.flip(finishManagedTest(db, host, bad))).phase,
        ).toBe("evidence");
      expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
      for (let i = 0; i < 2; i++)
        expect(yield* finishManagedTest(db, host, report)).toEqual(
          report.result,
        );
      expect(
        (yield* Effect.flip(
          finishManagedTest(
            db,
            host,
            reportFor(run, outcome === "failed" ? "passed" : "failed"),
          ),
        )).phase,
      ).toBe("evidence");
      const reader = yield* open(path);
      expect(
        (yield* Effect.flip(
          reserveManagedTest(reader, {
            ...next,
            eligible: (_setup, check) => check.action !== "reuse",
          }),
        )).phase,
      ).toBe("grant");
      expect(
        yield* reserveManagedTest(reader, {
          ...next,
          eligible: (_setup, check) =>
            check.action === "reuse" &&
            check.run.id === run.id &&
            check.result.result === outcome,
        }),
      ).toMatchObject({
        advisory: true,
        status: "reused",
        head: nextHead,
        result: outcome,
        origin: report.result,
      });
      expect(
        (yield* reserveManagedTest(reader, {
          ...host,
          current: Effect.succeed({ ...setup, serviceId: "other" }),
        })).status,
      ).toBe("reserved");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("unavailable, ambiguous, denied or damaged storage never authorizes another run", () =>
  Effect.gen(function* () {
    const memory = yield* open(":memory:");
    expect((yield* Effect.flip(initializeManagedRuns(memory))).phase).toBe(
      "store",
    );
    const path = yield* database;
    const db = yield* open(path);
    db.exec("PRAGMA synchronous=NORMAL");
    expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
      "store",
    );
    for (const settings of [
      "PRAGMA synchronous=FULL",
      "PRAGMA synchronous=EXTRA; PRAGMA fullfsync=OFF",
      "PRAGMA fullfsync=ON; PRAGMA journal_mode=WAL",
    ]) {
      db.exec(settings);
      expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
        "store",
      );
    }
    db.exec(
      "PRAGMA journal_mode=DELETE; PRAGMA synchronous=EXTRA; PRAGMA fullfsync=ON",
    );
    expect((yield* Effect.flip(reserveManagedTest(db, denied))).phase).toBe(
      "grant",
    );
    db.exec("BEGIN");
    expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
      "store",
    );
    db.exec("ROLLBACK");
    expect((yield* reserveManagedTest(db, host)).status).toBe("reserved");
    expect((yield* Effect.flip(initializeManagedRuns(db))).phase).toBe("store");
    db.exec(
      "UPDATE managed_tests SET entry=json_set(entry,'$.run.pin.scope.projectId','other')",
    );
    expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
      "store",
    );
    db.exec("UPDATE managed_tests SET entry='{}'");
    expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
      "store",
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test("a competing writer leaves no authority on busy and a retry observes the winner", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const owner = yield* open(path);
    const other = yield* open(path);
    other.exec("PRAGMA busy_timeout=0");
    owner.exec("BEGIN IMMEDIATE");
    expect((yield* Effect.flip(reserveManagedTest(other, host))).phase).toBe(
      "store",
    );
    owner.exec("ROLLBACK");
    expect((yield* reserveManagedTest(owner, host)).status).toBe("reserved");
    expect(
      (yield* reserveManagedTest(other, {
        ...host,
        eligible: (_setup, check) => check.action === "wait",
      })).status,
    ).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an insert loser must qualify independently to read the winner", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const writer = yield* open(path);
    const other = yield* open(path);
    const calls: string[] = [];
    const race: Host = {
      ...host,
      eligible: (_setup, check) => {
        calls.push(check.action);
        if (check.action !== "reserve") return false;
        // Interleave a competing connection exactly after the empty lookup.
        const run = {
          ...check.run,
          id: ManagedRun.fields.id.make("70000000-0000-4000-8000-000000000001"),
        };
        const entry = Option.getOrThrow(
          Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))({
            run,
            result: null,
          }),
        );
        writer
          .prepare("INSERT INTO managed_tests VALUES(?,?)")
          .run(run.key.fingerprint, entry);
        return true;
      },
    };
    expect((yield* Effect.flip(reserveManagedTest(other, race))).phase).toBe(
      "grant",
    );
    expect(calls).toEqual(["reserve", "wait"]);
    expect((yield* reserveManagedTest(other, host)).status).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));
