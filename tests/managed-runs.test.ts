import { expect, test } from "bun:test";

import { type Brand, Effect, Option, Schema } from "effect";

import { ManagedTestResult } from "../src/hosts/managed-results.ts";
import {
  ManagedRun,
  ManagedCommandExit,
  finishManagedCommand,
  finishManagedTest,
  initializeManagedRuns,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { pin, primary, common } from "./inputs-fixture.ts";
import { setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = Has<"ManagedRunId", typeof ManagedRun.Type.id>;
type Host = Parameters<typeof reserveManagedTest>[1];
const commandSetup = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ command: "unit", report: null }] },
  },
};
const host: Host = {
  current: Effect.succeed(commandSetup),
  read: trees(),
  eligible: () => true,
};
const denied: Host = { ...host, eligible: () => false };
const nextHead = "f".repeat(40);
const next: Host = {
  ...host,
  current: Effect.succeed({
    ...commandSetup,
    catalog: { ...commandSetup.catalog, head: nextHead },
    discovery: { ...setup.discovery, head: nextHead },
    registration: {
      pin: { ...pin, revision: nextHead, changeId: "C-25" },
      contributions: [common, { ...primary, revision: nextHead }],
    },
  }),
};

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
          current: Effect.succeed({ ...commandSetup, serviceId: "other" }),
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

test.each(["$.digest", "$.junitDigest", "$.trxDigest"])(
  "a pending or command-only result cannot carry %s",
  (column) =>
    Effect.gen(function* () {
      for (const completed of [false, true]) {
        const db = yield* open(yield* database);
        const job = yield* reserveManagedTest(db, host);
        if (job.status !== "reserved") return yield* Effect.die("expected job");
        if (completed)
          yield* finishManagedTest(db, host, reportFor(job.run, "passed"));
        db.prepare("UPDATE managed_tests SET entry=json_set(entry,?,?)").run(
          column,
          "a".repeat(64),
        );
        if (column === "$.junitDigest")
          db.exec(
            "UPDATE managed_tests SET entry=json_set(entry,'$.junitPath','report.xml')",
          );
        if (column === "$.trxDigest")
          db.exec(
            "UPDATE managed_tests SET entry=json_set(entry,'$.trxPath','report.trx')",
          );
        expect((yield* Effect.flip(reserveManagedTest(db, host))).phase).toBe(
          completed ? "evidence" : "store",
        );
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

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

type CommandHost = Parameters<typeof finishManagedCommand>[1];
const commands: CommandHost = {
  ...host,
  verified: () => false,
};

test.each([0, 1] as const)(
  "a verified exit %i completes only the matching command job",
  (exitCode) =>
    Effect.gen(function* () {
      const path = yield* database;
      const db = yield* open(path);
      const job = yield* reserveManagedTest(db, commands);
      if (job.status !== "reserved") return yield* Effect.die("expected job");
      const child = Bun.spawnSync(
        [process.execPath, "-e", "process.exit(" + exitCode + ")"],
        {
          env: {},
          stdin: "ignore",
          stdout: "ignore",
          stderr: "ignore",
        },
      );
      expect(child.signalCode).toBeUndefined();
      expect(child.exitCode).toBe(exitCode);
      const raw = {
        run: job.run,
        execution: setup.execution,
        termination: "exited",
        exitCode: child.exitCode,
        durationMs: 507,
      };
      const exit = yield* Schema.decodeUnknownEffect(ManagedCommandExit)(raw);
      expect<unknown>(
        yield* Schema.encodeEffect(ManagedCommandExit)(exit),
      ).toEqual(raw);
      const trusted: CommandHost = {
        ...commands,
        verified: (snapshot, actual) =>
          snapshot.serviceId === setup.serviceId &&
          Schema.toEquivalence(ManagedCommandExit)(actual, exit),
      };
      for (const bad of [
        { ...raw, termination: "timeout" },
        { ...raw, termination: "signal" },
        { ...raw, termination: "cancelled" },
        { ...raw, termination: undefined },
        { ...raw, exitCode: 2 },
        { ...raw, exitCode: -1 },
        { ...raw, exitCode: "0" },
        { ...raw, signal: "SIGKILL" },
        { ...raw, result: "passed" },
        { ...raw, durationMs: -1 },
        { ...raw, durationMs: 0.1 },
        {
          ...raw,
          execution: { ...raw.execution, runnerDigest: "b".repeat(64) },
        },
        { ...raw, execution: { ...raw.execution, command: "other" } },
        {
          ...raw,
          run: { ...raw.run, id: "70000000-0000-4000-8000-000000000001" },
        },
      ])
        expect(
          (yield* Effect.flip(
            finishManagedCommand(db, { ...trusted, verified: () => true }, bad),
          )).phase,
        ).toBe("evidence");
      for (const source of [commands, { ...trusted, eligible: () => false }])
        expect(
          (yield* Effect.flip(finishManagedCommand(db, source, raw))).phase,
        ).toBe("grant");
      expect((yield* reserveManagedTest(db, commands)).status).toBe("waiting");
      const expected = reportFor(
        job.run,
        exitCode === 0 ? "passed" : "failed",
      ).result;
      const calls: string[] = [];
      const audited: CommandHost = {
        ...trusted,
        eligible(snapshot, check) {
          calls.push(check.action);
          return trusted.eligible(snapshot, check);
        },
        verified(snapshot, exit) {
          calls.push("verified");
          return trusted.verified(snapshot, exit);
        },
      };
      expect(yield* finishManagedCommand(db, audited, raw)).toEqual(expected);
      expect(calls).toEqual(["finish", "verified", "finish"]);
      calls.length = 0;
      const reopened = yield* open(path);
      expect(yield* finishManagedCommand(reopened, audited, raw)).toEqual(
        expected,
      );
      expect(calls).toEqual(["finish", "verified", "finish"]);
      expect(
        (yield* Effect.flip(
          finishManagedCommand(
            reopened,
            { ...trusted, verified: () => true },
            { ...raw, exitCode: 1 - exitCode },
          ),
        )).phase,
      ).toBe("evidence");
      expect(yield* reserveManagedTest(reopened, commands)).toMatchObject({
        status: "reused",
        origin: expected,
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an exit cannot stand in for a selected report, even when the default is command-only", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const selected = {
      command: setup.execution.command,
      report: "reports/browser.json",
    };
    const configured = {
      ...setup,
      catalog: {
        ...setup.catalog,
        test: {
          required: true,
          approved: [...commandSetup.catalog.test.approved, selected],
        },
      },
      choices: {
        head: pin.revision,
        root: pin.root,
        test: selected,
      },
    };
    const source = {
      ...commands,
      current: Effect.succeed(configured),
      verifiedReport: () => true,
      verified: () => true,
    };
    const job = yield* reserveManagedTest(db, source);
    if (job.status !== "reserved") return yield* Effect.die("expected job");
    for (const outcome of ["passed", "failed"] as const)
      expect(
        (yield* Effect.flip(
          finishManagedTest(db, source, reportFor(job.run, outcome)),
        )).phase,
      ).toBe("evidence");
    for (const exitCode of [0, 1])
      expect(
        (yield* Effect.flip(
          finishManagedCommand(db, source, {
            run: job.run,
            execution: setup.execution,
            termination: "exited",
            exitCode,
            durationMs: 0,
          }),
        )).phase,
      ).toBe("evidence");
    expect((yield* reserveManagedTest(db, source)).status).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));

test("unsupported report paths cannot consume a run slot", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    for (const report of ["reports/unit.tap", "reports/unit.csv"]) {
      const current = {
        ...setup,
        catalog: {
          ...setup.catalog,
          test: {
            required: true,
            approved: [{ command: "unit", report }],
          },
        },
      };
      const source = {
        ...host,
        current: Effect.succeed(current),
        verifiedReport: () => true,
      };
      expect((yield* Effect.flip(reserveManagedTest(db, source))).phase).toBe(
        "evidence",
      );
    }
    expect(
      db.prepare("SELECT COUNT(*) AS jobs FROM managed_tests").get()?.["jobs"],
    ).toBe(0);
  }).pipe(Effect.scoped, Effect.runPromise));
