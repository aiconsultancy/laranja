import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { ManagedTestSetup } from "../src/hosts/managed-results.ts";
import {
  ManagedJUnitEvidence,
  ManagedRetry,
  ManagedRun,
  ManagedTestHistory,
  finishManagedJUnit,
  finishManagedTest,
  readManagedTestHistory,
  reserveManagedTest,
  retryManagedTest,
} from "../src/hosts/managed-runs.ts";
import { common, pin, primary } from "./inputs-fixture.ts";
import {
  check,
  execution,
  service,
  setup,
  trees,
  web,
} from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

type History = typeof ManagedTestHistory.Type;
type Finished = Extract<History["test"], { status: "passed" | "failed" }>;
type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"ManagedRunId", Finished["runId"]>,
  Has<"ManagedTestDurationMs", Finished["durationMs"]>,
  Has<"ManagedRunId", NonNullable<Finished["previous"]>["runId"]>,
];
type Reader = Parameters<typeof readManagedTestHistory>[1];
const host: Reader & Parameters<typeof finishManagedJUnit>[1] = {
  current: Effect.succeed(setup),
  read: trees(),
  authorizedHistory: () => true,
  confirmedHistory: () => true,
  eligible: () => true,
  verifiedJUnit: () => false,
};
const head = "f".repeat(40);
const next = {
  ...setup,
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
  registration: {
    pin: { ...pin, revision: head, changeId: "C-25" },
    contributions: [common, { ...primary, revision: head }],
  },
} satisfies typeof ManagedTestSetup.Encoded;
const sameRun = Schema.toEquivalence(ManagedRun);
const sameSetup = Schema.toEquivalence(ManagedTestSetup);

test.each([0, 1] as const)(
  "a verified attempt after one timeout has a single redacted origin across reopen and head change (exit %i)",
  (exitCode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const { timeout, run } = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open(file);
          const first = yield* reserveManagedTest(db, host);
          if (first.status !== "reserved")
            return yield* Effect.die("Missing first job");
          const timeout = yield* Schema.decodeEffect(ManagedRetry)({
            run: first.run,
            execution,
            operator: "user:private",
            reason: "timeout",
            worker: "stopped",
            durationMs: 30000,
            digest: "d".repeat(64),
          });
          expect((yield* readManagedTestHistory(db, host)).test).toMatchObject({
            status: "waiting",
            runId: first.run.id,
            match: "same-candidate",
          });
          const { run } = yield* retryManagedTest(
            db,
            {
              ...host,
              authorizedRetry: () => true,
              verifiedTimeout: (_, receipt) =>
                Schema.toEquivalence(ManagedRetry)(timeout, receipt),
            },
            timeout,
          );
          return { timeout, run };
        }),
      );
      const db = yield* open(file);
      db.exec("PRAGMA query_only=ON");
      const approved = yield* Schema.decodeEffect(ManagedTestSetup)(next);
      const reader = {
        ...host,
        current: Effect.succeed(next),
        eligible: (_, check) =>
          (check.action === "wait" || check.action === "reuse") &&
          sameRun(check.run, run),
        authorizedHistory: (setup, key) =>
          sameSetup(setup, approved) &&
          key?.fingerprint === run.key.fingerprint,
        confirmedHistory: (_, _key, recorded) =>
          !!recorded.run &&
          sameRun(recorded.run, run) &&
          !!recorded.previous &&
          sameRun(recorded.previous, timeout.run),
        verifiedTimeout: (_, receipt) =>
          Schema.toEquivalence(ManagedRetry)(timeout, receipt),
      } satisfies Reader;
      const origin = {
        required: true,
        runId: run.id,
        originHead: pin.revision,
        match: "matching-inputs",
        previous: {
          runId: timeout.run.id,
          reason: "timeout",
          durationMs: 30000,
        },
      } as const;
      const waiting = yield* readManagedTestHistory(db, reader);
      expect<unknown>(waiting.test).toEqual({
        ...origin,
        status: "waiting",
        reason: "awaiting-verified-result",
      });
      const bytes = readFileSync(
        new URL(
          exitCode
            ? "./fixtures/junit-red.xml.raw"
            : "./fixtures/junit-green.xml.raw",
          import.meta.url,
        ),
      );
      const exit = {
        run,
        execution,
        termination: "exited",
        exitCode,
        durationMs: 507,
      };
      const report = { exit, path: check.report, bytes };
      const signed = yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)({
        exit,
        path: check.report,
        digest: hash(bytes),
      });
      const verifiedJUnit: typeof host.verifiedJUnit = (_, evidence) =>
        Schema.toEquivalence(ManagedJUnitEvidence)(signed, evidence);
      const writer = yield* open(file);
      const trusted = {
        ...host,
        verifiedTimeout: reader.verifiedTimeout,
        verifiedJUnit,
      };
      expect(
        (yield* Effect.flip(
          finishManagedJUnit(writer, trusted, {
            ...report,
            bytes: bytes.subarray(0, -1),
          }),
        )).phase,
      ).toBe("evidence");
      expect(yield* readManagedTestHistory(db, reader)).toEqual(waiting);
      yield* finishManagedJUnit(writer, trusted, report);
      const read = (patch: Partial<Reader>) =>
        readManagedTestHistory(db, { ...reader, verifiedJUnit, ...patch });
      const late = (change: () => void) => {
        let eligible = true;
        return read({
          eligible: () => eligible,
          confirmedHistory: () => {
            change();
            eligible = false;
            return true;
          },
        });
      };
      expect((yield* Effect.flip(late(() => {}))).phase).toBe("grant");
      let keyVisible = true;
      const afterLoss: string[] = [];
      const expired = yield* Effect.flip(
        read({
          authorizedHistory: () => keyVisible,
          canDiscloseTimeout: () => {
            keyVisible = false;
            return true;
          },
          eligible: () => {
            if (!keyVisible) afterLoss.push("attempt");
            return true;
          },
          verifiedTimeout: () => {
            afterLoss.push("timeout");
            return true;
          },
        }),
      );
      expect(expired.phase).toBe("grant");
      expect(keyVisible).toBe(false);
      expect(afterLoss).toEqual([]);
      let attemptVisible = true;
      let samples = 0;
      const lostAttempt = yield* Effect.flip(
        read({
          canDiscloseAttempt: () => attemptVisible,
          canDiscloseTimeout: () => {
            if (++samples === 2) attemptVisible = false;
            return true;
          },
          eligible: () => {
            if (!attemptVisible) afterLoss.push("attempt");
            return true;
          },
          verifiedTimeout: () => {
            afterLoss.push("timeout");
            return true;
          },
        }),
      );
      expect(lostAttempt.phase).toBe("grant");
      expect(attemptVisible).toBe(false);
      expect(afterLoss).toEqual([]);
      let timeoutVisible = true;
      const withdrawn = yield* Effect.flip(
        read({
          canDiscloseTimeout: () => timeoutVisible,
          verifiedJUnit: () => {
            afterLoss.push("junit");
            return true;
          },
          confirmedHistory: () => {
            afterLoss.push("chain");
            return true;
          },
          verifiedTimeout: (candidate, receipt) => {
            timeoutVisible = false;
            return reader.verifiedTimeout(candidate, receipt);
          },
        }),
      );
      expect(timeoutVisible).toBe(false);
      expect(withdrawn.phase).toBe("grant");
      expect(afterLoss).toEqual([]);
      const completed = yield* read({});
      const publicView =
        yield* Schema.encodeEffect(ManagedTestHistory)(completed);
      expect<unknown>(completed).toEqual(publicView);
      expect(publicView).toEqual({
        advisory: true,
        installationId: setup.installationId,
        serviceId: setup.serviceId,
        scope: pin.scope,
        changeId: "C-25",
        head,
        version: pin.version,
        candidateId: pin.candidateId,
        generation: pin.generation,
        test: {
          ...origin,
          status: exitCode ? "failed" : "passed",
          durationMs: 507,
        },
      });
      for (const patch of [
        { eligible: () => false },
        { verifiedTimeout: () => false },
        { verifiedJUnit: () => false },
        { current: Effect.succeed(setup) },
        { current: Effect.succeed({ ...next, serviceId: "other" }) },
        { current: Effect.succeed({ ...next, installationId: "other" }) },
        {
          current: Effect.succeed({
            ...next,
            execution: { ...execution, trustDigest: "7".repeat(64) },
          }),
        },
      ])
        expect((yield* Effect.flip(read(patch))).phase).toBe("grant");
      let active = true;
      expect(
        (yield* Effect.flip(
          read({
            authorizedHistory: () => active,
            verifiedJUnit: () => {
              active = false;
              return true;
            },
          }),
        )).phase,
      ).toBe("grant");
      expect(active).toBe(false);
      writer.exec("CREATE TEMP TABLE saved AS SELECT entry FROM managed_tests");
      writer.exec(
        "UPDATE managed_tests SET entry=json_remove(entry, '$.junitPath', '$.junitDigest')",
      );
      expect((yield* Effect.flip(read({}))).phase).toBe("evidence");
      active = true;
      expect(
        (yield* Effect.flip(
          read({
            authorizedHistory: () => active,
            verifiedTimeout: () => {
              active = false;
              return true;
            },
          }),
        )).phase,
      ).toBe("grant");
      expect(active).toBe(false);
      expect(
        (yield* Effect.flip(read({ confirmedHistory: () => false }))).phase,
      ).toBe("grant");
      expect((yield* Effect.flip(late(() => {}))).phase).toBe("grant");
      active = true;
      expect(
        (yield* Effect.flip(
          read({
            authorizedHistory: () => active,
            confirmedHistory: () => {
              writer.exec("UPDATE managed_tests SET entry='{}'");
              active = false;
              return true;
            },
          }),
        )).phase,
      ).toBe("grant");
      writer.exec("UPDATE managed_tests SET entry=(SELECT entry FROM saved)");
      writer.exec(
        "UPDATE managed_tests SET entry=json_set(json_remove(entry, '$.junitPath', '$.junitDigest'), '$.result', NULL)",
      );
      expect(
        (yield* Effect.flip(
          read({
            confirmedHistory: (_, _key, chain) => chain.result !== null,
          }),
        )).phase,
      ).toBe("grant");
      writer.exec("UPDATE managed_tests SET entry=(SELECT entry FROM saved)");
      // A replacement stripped of its timeout is a valid legacy shape,
      // but independent records cannot confirm that shorter chain.
      writer.exec(
        "UPDATE managed_tests SET entry=json_remove(entry, '$.retry')",
      );
      expect((yield* Effect.flip(read({}))).phase).toBe("grant");
      writer.exec("DELETE FROM managed_tests");
      expect((yield* Effect.flip(read({}))).phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("absent, held and skipped plans explain blocked work without reserving or reading private evidence", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    db.exec("PRAGMA query_only=ON");
    const never = () => {
      throw new Error("unexpected lookup");
    };
    const reader = { ...host, eligible: never, verifiedJUnit: never };
    expect((yield* readManagedTestHistory(db, reader)).test).toEqual({
      status: "held",
      reason: "unreserved",
      required: true,
    });
    expect(db.prepare("SELECT * FROM managed_tests").get()).toBeUndefined();
    const held = { ...setup, catalog: { ...setup.catalog, images: [] } };
    const skipped = {
      ...setup,
      discovery: {
        ...setup.discovery,
        services: [{ ...service, setup: { ...service.setup, test: null } }],
      },
      catalog: { ...setup.catalog, test: { required: false, approved: [] } },
    };
    db.exec("BEGIN"); // Any attempt to read the store now fails its autocommit check.
    for (const current of [held, skipped]) {
      const source = {
        ...reader,
        read: never,
        current: Effect.succeed(current),
      };
      const view = yield* readManagedTestHistory(db, source);
      expect(yield* reserveManagedTest(db, source)).not.toHaveProperty("setup");
      expect(view.test).toEqual(
        current === held
          ? { status: "held", reason: "review", reasons: ["runner-image"] }
          : {
              status: "skipped",
              required: false,
              reason: "optional-unconfigured",
            },
      );
      expect(
        (yield* Effect.flip(
          readManagedTestHistory(db, {
            ...source,
            authorizedHistory: () => false,
          }),
        )).phase,
      ).toBe("grant");
    }
    db.exec("ROLLBACK");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an independently pinned fingerprint detects drift and concurrent reservations", () =>
  Effect.gen(function* () {
    const file = yield* database;
    const db = yield* open(file);
    const other = yield* open(file);
    const compete = Effect.runSyncWith(yield* Effect.context<never>());
    const race = readManagedTestHistory(db, {
      ...host,
      confirmedHistory: (_, _key, history) => {
        if (!history.run)
          expect(compete(reserveManagedTest(other, host)).status).toBe(
            "reserved",
          );
        return true;
      },
    });
    expect((yield* Effect.flip(race)).phase).toBe("changed");
    const refused = readManagedTestHistory(db, {
      ...host,
      confirmedHistory: () => {
        other.exec("DELETE FROM managed_tests");
        return false;
      },
    });
    expect((yield* Effect.flip(refused)).phase).toBe("grant");
    expect((yield* reserveManagedTest(other, host)).status).toBe("reserved");
    let allowed = true;
    const pending = readManagedTestHistory(db, {
      ...host,
      eligible: () => allowed,
      confirmedHistory: () => {
        allowed = false;
        return true;
      },
    });
    expect((yield* Effect.flip(pending)).phase).toBe("grant");
    const confirmed = yield* reserveManagedTest(other, host);
    if (confirmed.status !== "waiting") return yield* Effect.die("Missing job");
    const drift = readManagedTestHistory(db, {
      ...host,
      read: trees({ ...web, "bun.lock": web["apps/web/sibling.ts"] }),
      authorizedHistory: (_, key) =>
        key?.fingerprint === confirmed.key.fingerprint,
    });
    expect((yield* Effect.flip(drift)).phase).toBe("grant");
    db.exec("UPDATE managed_tests SET entry = '{}'");
    expect(
      (yield* Effect.flip(
        readManagedTestHistory(db, { ...host, authorizedHistory: () => false }),
      )).phase,
    ).toBe("grant");
    expect((yield* Effect.flip(readManagedTestHistory(db, host))).phase).toBe(
      "store",
    );
  }).pipe(Effect.scoped, Effect.runPromise));

test("command-only history needs the authenticated summary even for the same candidate", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const source = {
      ...host,
      current: Effect.succeed({
        ...setup,
        catalog: {
          ...setup.catalog,
          test: { required: true, approved: [{ ...check, report: null }] },
        },
      }),
    };
    const first = yield* reserveManagedTest(db, source);
    if (first.status !== "reserved") return yield* Effect.die("Missing run");
    const { run } = first;
    const result = {
      key: run.key,
      head: run.pin.revision,
      result: "failed",
      durationMs: 42,
    };
    yield* finishManagedTest(db, source, { run, result });
    const read = readManagedTestHistory(db, {
      ...source,
      eligible: (_, entry) =>
        entry.action === "reuse" &&
        sameRun(entry.run, run) &&
        entry.result.result === result.result &&
        entry.result.durationMs === result.durationMs,
    });
    expect<unknown>((yield* read).test).toEqual({
      status: "failed",
      required: true,
      match: "same-candidate",
      runId: run.id,
      originHead: pin.revision,
      durationMs: 42,
    });
    db.exec(
      "UPDATE managed_tests SET entry=json_set(entry, '$.result.result', 'passed')",
    );
    expect((yield* Effect.flip(read)).phase).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));
