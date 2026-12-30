import { expect, test } from "bun:test";
import { createHash } from "node:crypto";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Clock, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import {
  checkManagedDuplicate,
  ManagedTriggerHost,
} from "../src/hosts/managed-duplicate.ts";
import {
  checkManagedRegistration,
  ManagedRegistrationCheck,
} from "../src/hosts/managed-registration.ts";
import {
  ManagedTestResult,
  ManagedExecution,
  ManagedTestSetup,
} from "../src/hosts/managed-results.ts";
import {
  ManagedJUnitEvidence,
  ManagedRun,
  finishManagedJUnit,
  reserveIntegratedTest,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { common, pin, primary } from "./inputs-fixture.ts";
import { check, execution, setup, trees, web } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

const head = "e".repeat(40);
const source = { ...pin.source, ref: "refs/heads/main" };
const integrated = {
  ...setup,
  registration: {
    pin: { ...pin, source, revision: head },
    contributions: [common, { ...primary, source, revision: head }],
  },
  catalog: { ...setup.catalog, head },
  discovery: { ...setup.discovery, head },
};
const sameSetup = Schema.toEquivalence(ManagedTestSetup);
const sameRun = Schema.toEquivalence(ManagedRun);
const sameExecution = Schema.toEquivalence(ManagedExecution);
const sameProof = Schema.toEquivalence(ManagedJUnitEvidence);

const program = (green: boolean) =>
  [
    'import { expect, test } from "bun:test";',
    'test("passes", () => { expect(true).toBe(true); });',
    green
      ? 'test("result", () => { expect(2).toBe(2); });'
      : 'test("result", () => { expect(1).toBe(2); });',
    "",
  ].join("\n");

// Use the exact child source as a Git blob in the otherwise synthetic tree.
function inputs(green: boolean) {
  const bytes = Buffer.from(program(green));
  const blob = createHash("sha1")
    .update("blob " + bytes.length + "\0")
    .update(bytes)
    .digest("hex");
  return { ...web, "apps/web/runner.test.ts": "100644 blob " + blob };
}

// This fixed child is the only executable fixture. No branch content,
// inherited credentials, configurable paths or command interpolation.
const execute = Effect.fnUntraced(function* (
  green: boolean,
  run: typeof ManagedRun.Type,
  starts: (typeof ManagedRun.Type)[],
) {
  const cwd = yield* Effect.acquireRelease(
    Effect.sync(() => mkdtempSync(join(tmpdir(), "managed-junit-"))),
    (path) => Effect.sync(() => rmSync(path, { recursive: true, force: true })),
  );
  mkdirSync(join(cwd, "reports"));
  writeFileSync(join(cwd, "runner.test.ts"), program(green));
  const start = performance.now();
  const child = Bun.spawnSync(
    [
      process.execPath,
      "test",
      "--reporter=junit",
      "--reporter-outfile=reports/unit.xml",
    ],
    {
      cwd,
      env: { HOME: cwd },
      stdin: "ignore",
      stdout: "ignore",
      stderr: "ignore",
      timeout: 10000,
    },
  );
  starts.push(run);
  const durationMs = Math.ceil(performance.now() - start);
  expect(child.signalCode).toBeUndefined();
  expect(child.exitCode).toBe(green ? 0 : 1);
  return {
    bytes: readFileSync(join(cwd, check.report)),
    durationMs,
    exitCode: child.exitCode,
  };
});

test.each(["matching", "red", "different lock"] as const)(
  "reuse a real Bun result after reopening the journal (%s)",
  (mode) =>
    Effect.gen(function* () {
      expect(Bun.version).toBe("1.5.0");
      const path = yield* database;
      const changed = mode === "different lock";
      const green = mode !== "red";
      const files = inputs(green);
      const preview = yield* Schema.decodeEffect(ManagedTestSetup)(setup);
      const merge =
        yield* Schema.decodeUnknownEffect(ManagedTestSetup)(integrated);
      let pending: typeof ManagedRun.Type | undefined;
      const runs: (typeof ManagedRun.Type)[] = [];
      const proofs: (typeof ManagedJUnitEvidence.Type)[] = [];
      const host: Parameters<typeof finishManagedJUnit>[1] = {
        current: Effect.succeed(setup),
        read: (input) =>
          trees(
            changed &&
              input.revision === head &&
              input.source.repositoryId === pin.source.repositoryId
              ? { ...files, "bun.lock": "100644 blob " + "9".repeat(40) }
              : files,
          )(input),
        eligible: (current, entry) =>
          (sameSetup(current, preview) || sameSetup(current, merge)) &&
          (entry.action === "reserve" ||
            (entry.action === "wait" &&
              !!pending &&
              sameRun(pending, entry.run)) ||
            runs.some((run) => sameRun(run, entry.run))),
        verifiedJUnit: (_, evidence) =>
          proofs.some((proof) => sameProof(proof, evidence)),
      };
      const compare: Parameters<typeof reserveIntegratedTest>[1] = {
        ...host,
        current: Effect.succeed({ preview: setup, integrated }),
        authorized: (pair) =>
          sameSetup(pair.preview, preview) && sameSetup(pair.integrated, merge),
      };
      const finish = Effect.fnUntraced(function* (
        run: typeof ManagedRun.Type,
        current: typeof ManagedTestSetup.Type,
      ) {
        expect(
          runs.some((prior) => prior.key.fingerprint === run.key.fingerprint),
        ).toBe(false);
        const { bytes, durationMs, exitCode } = yield* execute(
          green,
          run,
          runs,
        );
        const exit = {
          run,
          execution,
          termination: "exited",
          durationMs,
          exitCode,
        };
        proofs.push(
          yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)({
            exit,
            path: check.report,
            digest: hash(bytes),
          }),
        );
        const db = yield* open(path);
        yield* finishManagedJUnit(
          db,
          { ...host, current: Effect.succeed(current) },
          { exit, path: check.report, bytes },
        );
      });
      const first = yield* Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open(path);
          const job = yield* reserveManagedTest(db, host);
          if (job.status !== "reserved")
            return yield* Effect.die("Missing preview");
          yield* finish(job.run, preview);
          return job.run;
        }),
      );
      const reserveMerge = Effect.scoped(
        Effect.gen(function* () {
          const db = yield* open(path);
          return (yield* reserveIntegratedTest(db, compare)).attempt;
        }),
      );
      const replay = yield* Effect.scoped(
        open(path).pipe(Effect.flatMap((db) => reserveManagedTest(db, host))),
      );
      expect(replay).toMatchObject({
        status: "reused",
        origin: { head: pin.revision },
        result: green ? "passed" : "failed",
      });
      if (replay.status !== "reused")
        return yield* Effect.die("Missing replay");
      const proofOfFirst = proofs.find((item) => sameRun(item.exit.run, first));
      if (!proofOfFirst) return yield* Effect.die("Missing first report");
      const measurement = {
        run: first,
        execution: proofOfFirst.exit.execution,
        result: replay.origin,
      };
      const active = { id: "preview", enabled: true, event: "candidate" };
      const proposed = { ...active, id: "integration" };
      const advice = (
        trigger = proposed,
        sample = measurement,
        existing = active,
      ) =>
        checkManagedDuplicate.pipe(
          Effect.provideService(ManagedTriggerHost, {
            current: Effect.succeed({
              active: preview,
              proposed: merge,
              measurement: sample,
            }),
            read: host.read,
            authorized: (pair) =>
              sameSetup(pair.active, preview) &&
              sameSetup(pair.proposed, merge),
            confirmed: (pair) =>
              existing.id === active.id &&
              trigger.id === proposed.id &&
              existing.enabled &&
              trigger.enabled &&
              existing.event === trigger.event &&
              sameSetup(pair.active, preview) &&
              sameSetup(pair.proposed, merge),
            verifiedRun: ({ run, execution: actual, result }) =>
              sameRun(run, proofOfFirst.exit.run) &&
              sameExecution(actual, proofOfFirst.exit.execution) &&
              result.durationMs === proofOfFirst.exit.durationMs &&
              result.result ===
                (proofOfFirst.exit.exitCode === 0 ? "passed" : "failed") &&
              host.verifiedJUnit(preview, proofOfFirst),
          }),
        );
      for (const other of [
        active,
        { ...proposed, id: "replacement" },
        { ...proposed, enabled: false },
        { ...proposed, event: "push" },
      ]) {
        expect((yield* Effect.flip(advice(other))).phase).toBe("grant");
      }
      for (const other of [
        { ...active, id: "other-preview" },
        { ...active, enabled: false },
      ]) {
        expect(
          (yield* Effect.flip(advice(proposed, measurement, other))).phase,
        ).toBe("grant");
      }
      if (changed)
        expect(yield* advice()).toEqual({
          advisory: true,
          status: "different",
          reason: "changed-inputs",
        });
      else {
        const warning = {
          advisory: true,
          status: "duplicate",
          reason: "matching-inputs",
        } as const;
        expect(yield* advice()).toEqual({
          ...warning,
          cost: {
            status: "measured",
            durationMs: proofOfFirst.exit.durationMs,
          },
        });
        const altered = ManagedTestResult.fields.durationMs.make(
          replay.origin.durationMs + 1,
        );
        for (const result of [
          { ...replay.origin, result: green ? "failed" : "passed" } as const,
          { ...replay.origin, durationMs: altered },
        ])
          expect(yield* advice(proposed, { ...measurement, result })).toEqual({
            ...warning,
            cost: { status: "unknown" },
          });
      }
      expect(runs).toHaveLength(1);
      const attempt = yield* reserveMerge;
      expect(attempt?.status).toBe(changed ? "reserved" : "reused");
      let selected = first;
      if (attempt?.status === "reserved") {
        selected = attempt.run;
        pending = selected;
        expect(yield* reserveMerge).toMatchObject({
          status: "waiting",
          key: selected.key,
        });
        pending = undefined;
        yield* Effect.scoped(finish(selected, merge));
      } else {
        expect(attempt).toMatchObject({
          status: "reused",
          origin: { head: pin.revision },
        });
      }
      expect(runs).toHaveLength(changed ? 2 : 1);
      const db = yield* open(path);
      db.exec("PRAGMA query_only=ON");
      expect((yield* reserveIntegratedTest(db, compare)).attempt).toMatchObject(
        {
          status: "reused",
          result: green ? "passed" : "failed",
          origin: { head: selected.pin.revision, key: selected.key },
        },
      );
      const proof = proofs.find((item) => sameRun(item.exit.run, selected));
      if (!proof) return yield* Effect.die("Missing execution evidence");
      const record = yield* Schema.decodeEffect(ManagedRegistrationCheck)({
        destination: {
          origin: "https://example.com",
          environment: "production",
          scope: pin.scope,
          installationId: setup.installationId,
          serviceId: setup.serviceId,
        },
        preview,
        integrated: merge,
        run: selected,
        registration: {
          action: "register",
          generation: 1,
          candidateHead: head,
          receipt: {
            changeId: pin.changeId,
            version: pin.version,
            proposalDigest: pin.proposalDigest,
            root: pin.root,
            head: pin.revision,
            key: "c".repeat(32),
            artifactDigest: hash("retained site"),
            expires: (yield* Clock.currentTimeMillis) + 60000,
          },
        },
      });
      const verify = checkManagedRegistration(db, {
        current: Effect.succeed(record),
        authorized: (current) =>
          Schema.toEquivalence(ManagedRegistrationCheck)(current, record),
        history: {
          read: host.read,
          verifiedJUnit: host.verifiedJUnit,
          eligible: (current, entry) =>
            entry.action === "reuse" &&
            sameRun(entry.run, selected) &&
            host.eligible(current, entry),
          authorizedHistory: (_, key) =>
            key?.fingerprint === selected.key.fingerprint,
          confirmedHistory: (_, _key, chain) =>
            !!chain.run &&
            sameRun(chain.run, selected) &&
            !chain.previous &&
            chain.result?.result === (green ? "passed" : "failed") &&
            chain.result?.durationMs === proof.exit.durationMs,
        },
      });
      if (green)
        expect((yield* verify).history.test).toMatchObject({
          status: "passed",
          runId: selected.id,
        });
      else expect((yield* Effect.flip(verify)).phase).toBe("evidence");
      proofs.splice(proofs.indexOf(proof), 1);
      expect(proofs).toHaveLength(changed ? 1 : 0);
      if (!changed)
        expect(yield* advice()).toEqual({
          advisory: true,
          status: "duplicate",
          reason: "matching-inputs",
          cost: { status: "unknown" },
        });
      expect((yield* Effect.flip(verify)).phase).toBe("grant");
      expect(
        (yield* Effect.flip(reserveIntegratedTest(db, compare))).phase,
      ).toBe("grant");
      expect(runs).toHaveLength(changed ? 2 : 1);
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
