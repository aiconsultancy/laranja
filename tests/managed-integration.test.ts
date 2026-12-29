import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { Effect, Option, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { planIntegratedTest } from "../src/hosts/managed-integration.ts";
import {
  ManagedTestResult,
  ManagedTestSetup,
} from "../src/hosts/managed-results.ts";
import {
  ManagedRun,
  ManagedRetry,
  retryManagedTest,
  finishManagedJUnit,
  ManagedJUnitEvidence,
  finishManagedTest,
  reserveManagedTest,
  reserveIntegratedTest,
} from "../src/hosts/managed-runs.ts";
import { Revision } from "../src/preview-plan/index.ts";
import { common, pin, primary, script } from "./inputs-fixture.ts";
import {
  check,
  execution,
  service,
  setup,
  trees,
  web,
} from "./managed-fixture.ts";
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
    const db = yield* open(yield* database);
    const count = () =>
      db.prepare("SELECT fingerprint FROM managed_tests").all().length;
    const operator = {
      ...host,
      eligible: () => true,
      verifiedJUnit: () => true,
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
      const pending = yield* reserveIntegratedTest(db, {
        ...operator,
        current: Effect.succeed({ ...pair, integrated: next }),
      });
      expect(pending).toMatchObject({
        plan: { status: "held", reason },
        attempt: null,
      });
      expect(count()).toBe(0);
    }
    const blocked = yield* reserveIntegratedTest(db, {
      ...operator,
      current: Effect.succeed({ preview: review, integrated }),
    });
    expect(blocked).toMatchObject({
      plan: { status: "held", reason: "preview-review" },
      attempt: null,
    });
    expect(count()).toBe(0);
    const added = {
      ...operator,
      current: Effect.succeed({ preview: skipped, integrated }),
    };
    const lost = yield* Effect.flip(
      reserveIntegratedTest(db, { ...added, authorized: () => count() === 0 }),
    );
    expect(lost.phase).toBe("grant");
    expect(count()).toBe(1);
    expect(yield* reserveIntegratedTest(db, added)).toMatchObject({
      plan: { status: "replan", reason: "no-preview-test" },
      attempt: { status: "waiting" },
    });
    expect(count()).toBe(1);
  }).pipe(Effect.scoped, Effect.runPromise));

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
        let reads = 0;
        const reserve = (current: unknown, store = db) =>
          reserveIntegratedTest(store, {
            current: Effect.succeed({ preview, integrated: current }),
            authorized: (selection) =>
              currentPair() &&
              sameSetup(original, selection.preview) &&
              sameSetup(approved, selection.integrated),
            read: (input) => {
              reads++;
              return sourceRead(input);
            },
            eligible: (selected, entry) =>
              sameSetup(approved, selected) &&
              (entry.action !== "reuse" ||
                (sameRun(entry.run, run) &&
                  sameReceipt(entry.result, receipt))),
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
          const prepare = missing.prepare.bind(missing);
          const statements: string[] = [];
          missing.prepare = (sql) => {
            statements.push(sql);
            return prepare(sql);
          };
          expect((yield* Effect.flip(reserve(next, missing))).phase).toBe(
            "grant",
          );
          expect(statements.some((sql) => /INSERT/i.test(sql))).toBe(false);
          expect(statements.some((sql) => /SELECT/i.test(sql))).toBe(true);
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
          ).toBe("changed");
        }
        const before = reads;
        const { plan, attempt: result } = yield* reserve(next);
        expect(reads - before).toBe(4);
        expect(plan.status).toBe(changed ? "replan" : "matching-inputs");
        expect(result?.status).toBe(expected);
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

test("an integrated replacement requires its original job and report after reopening", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const db = yield* open(path);
    let allowed = true;
    let revoke = false;
    let proof: typeof ManagedJUnitEvidence.Type | undefined;
    const operator: Parameters<typeof reserveIntegratedTest>[1] = {
      ...host,
      read: (input) =>
        trees(
          input.source.ref === source.ref
            ? { ...web, "bun.lock": script }
            : web,
        )(input),
      authorized: () => allowed,
      eligible: (_, entry) => {
        if (revoke) allowed = false;
        return entry.action !== "finish";
      },
      verifiedJUnit: (_, evidence) =>
        !!proof && Schema.toEquivalence(ManagedJUnitEvidence)(proof, evidence),
    };
    revoke = true;
    expect(
      (yield* Effect.flip(reserveIntegratedTest(db, operator))).phase,
    ).toBe("grant");
    expect(
      db.prepare("SELECT fingerprint FROM managed_tests").all(),
    ).toHaveLength(0);
    allowed = true;
    revoke = false;
    const first = yield* reserveIntegratedTest(db, operator);
    expect(first.plan).toMatchObject({
      status: "replan",
      reason: "changed-inputs",
    });
    if (first.attempt?.status !== "reserved")
      return yield* Effect.die("Missing integrated reservation");
    const { run } = first.attempt;
    expect(run.pin.revision).toBe(Revision.make(head));
    const other = yield* open(path);
    expect(
      (yield* reserveIntegratedTest(other, operator)).attempt?.status,
    ).toBe("waiting");
    const bytes = readFileSync(
      new URL("./fixtures/junit-green.xml.raw", import.meta.url),
    );
    const exit = {
      run,
      execution,
      termination: "exited",
      exitCode: 0,
      durationMs: 507,
    } as const;
    proof = yield* Schema.decodeEffect(ManagedJUnitEvidence)({
      exit,
      path: check.report,
      digest: hash(bytes),
    });
    yield* finishManagedJUnit(
      db,
      {
        ...operator,
        current: Effect.succeed(integrated),
        eligible: () => true,
        verifiedJUnit: (_, seen) =>
          !!proof && Schema.toEquivalence(ManagedJUnitEvidence)(proof, seen),
      },
      { exit, path: check.report, bytes },
    );
    expect(
      (yield* reserveIntegratedTest(other, operator)).attempt,
    ).toMatchObject({
      status: "reused",
      result: "passed",
      origin: { head, durationMs: 507 },
    });
    const match = {
      ...operator,
      current: Effect.succeed({ preview: integrated, integrated }),
    };
    expect(yield* reserveIntegratedTest(other, match)).toMatchObject({
      plan: { status: "matching-inputs" },
      attempt: { status: "reused", result: "passed" },
    });
    for (const candidate of [match, operator]) {
      let verified = false;
      const failure = yield* Effect.flip(
        reserveIntegratedTest(other, {
          ...candidate,
          verifiedJUnit: (setup, evidence) => {
            if (verified) return false;
            verified = operator.verifiedJUnit?.(setup, evidence) === true;
            return verified;
          },
        }),
      );
      expect(verified).toBe(true);
      expect(failure.phase).toBe("grant");
    }
    proof = undefined;
    expect(
      (yield* Effect.flip(reserveIntegratedTest(other, match))).phase,
    ).toBe("grant");
    expect(
      (yield* Effect.flip(reserveIntegratedTest(other, operator))).phase,
    ).toBe("grant");
    expect(
      other.prepare("SELECT fingerprint FROM managed_tests").all(),
    ).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unresolved integrated recipe reserves nothing and mapping loss stops before insertion", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const review = {
      ...integrated,
      catalog: { ...integrated.catalog, images: [] },
    };
    const operator = {
      ...host,
      eligible: () => true,
      verifiedJUnit: () => true,
    };
    const decision = yield* reserveIntegratedTest(db, {
      ...operator,
      current: Effect.succeed({ ...pair, integrated: review }),
    });
    expect(decision).toMatchObject({
      plan: { status: "held", reason: "review" },
      attempt: null,
    });
    let reads = 0;
    const stale = yield* Effect.flip(
      reserveIntegratedTest(db, {
        ...operator,
        current: Effect.sync(() =>
          ++reads === 1 ? { preview: review, integrated } : pair,
        ),
      }),
    );
    expect(stale.phase).toBe("changed");
    expect(
      db.prepare("SELECT fingerprint FROM managed_tests").all(),
    ).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an integrated reservation survives withdrawal of only its action grant at commit", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const db = yield* open(path);
    const observer = yield* open(path);
    const operator: Parameters<typeof reserveIntegratedTest>[1] = {
      ...host,
      read: (input) =>
        trees(
          input.source.ref === source.ref
            ? { ...web, "bun.lock": script }
            : web,
        )(input),
      eligible: () => true,
      verifiedJUnit: () => true,
    };
    const seen: (typeof ManagedRun.Type)[] = [];
    const result = yield* Effect.flip(
      reserveIntegratedTest(db, {
        ...operator,
        eligible(_, entry) {
          expect(entry.action).toBe("reserve");
          seen.push(entry.run);
          return (
            observer.prepare("SELECT fingerprint FROM managed_tests").all()
              .length === 0
          );
        },
      }),
    );
    expect(result.phase).toBe("grant");
    expect(seen).toHaveLength(2);
    expect(seen[1]).toEqual(seen[0]);
    expect(
      observer.prepare("SELECT fingerprint FROM managed_tests").all(),
    ).toHaveLength(1);
    expect(
      (yield* reserveIntegratedTest(observer, operator)).attempt?.status,
    ).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an integrated insert loser must retain the winner's wait grant through delivery", () =>
  Effect.gen(function* () {
    const path = yield* database;
    const db = yield* open(path);
    const writer = yield* open(path);
    const winner = ManagedRun.fields.id.make(
      "70000000-0000-4000-8000-000000000001",
    );
    const calls: string[] = [];
    const winners: (typeof winner)[] = [];
    const result = yield* Effect.flip(
      reserveIntegratedTest(db, {
        ...host,
        read: (input) =>
          trees(
            input.source.ref === source.ref
              ? { ...web, "bun.lock": script }
              : web,
          )(input),
        verifiedJUnit: () => true,
        eligible(_, entry) {
          calls.push(entry.action);
          if (entry.action === "reserve") {
            const run = { ...entry.run, id: winner };
            const bytes = Option.getOrThrow(
              Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))({
                run,
                result: null,
              }),
            );
            writer
              .prepare("INSERT INTO managed_tests VALUES(?,?)")
              .run(run.key.fingerprint, bytes);
            return true;
          }
          winners.push(entry.run.id);
          return calls.length === 2;
        },
      }),
    );
    expect(result.phase).toBe("grant");
    expect(calls).toEqual(["reserve", "wait", "wait"]);
    expect(winners).toEqual([winner, winner]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an integrated wait cannot outlive verification of the original timeout", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const operator = {
      ...host,
      read: (input: Parameters<typeof host.read>[0]) =>
        trees(
          input.source.ref === source.ref
            ? { ...web, "bun.lock": script }
            : web,
        )(input),
      eligible: () => true,
      verifiedJUnit: () => true,
    };
    const first = yield* reserveIntegratedTest(db, operator);
    if (first.attempt?.status !== "reserved")
      return yield* Effect.die("Missing first job");
    const timeout = yield* Schema.decodeEffect(ManagedRetry)({
      run: first.attempt.run,
      execution,
      operator: "user:private",
      reason: "timeout",
      worker: "stopped",
      durationMs: 30000,
      digest: "d".repeat(64),
    });
    const checked: Parameters<typeof reserveIntegratedTest>[1] = {
      ...operator,
      verifiedTimeout: (_, receipt) =>
        Schema.toEquivalence(ManagedRetry)(timeout, receipt),
    };
    yield* retryManagedTest(
      db,
      {
        ...checked,
        current: Effect.succeed(integrated),
        authorizedRetry: () => true,
        verifiedTimeout: (_, receipt) =>
          Schema.toEquivalence(ManagedRetry)(timeout, receipt),
      },
      timeout,
    );
    expect((yield* reserveIntegratedTest(db, checked)).attempt?.status).toBe(
      "waiting",
    );
    let verified = false;
    const failure = yield* Effect.flip(
      reserveIntegratedTest(db, {
        ...checked,
        verifiedTimeout: (_, receipt) => {
          if (verified) return false;
          verified = Schema.toEquivalence(ManagedRetry)(timeout, receipt);
          return verified;
        },
      }),
    );
    expect(verified).toBe(true);
    expect(failure.phase).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["replacement", "withdrawal", "lost wait"])(
  "an integrated handoff refuses %s during the journal read",
  (fault) =>
    Effect.gen(function* () {
      const path = yield* database;
      const db = yield* open(path);
      const other = yield* open(path);
      let allowed = true;
      const operator: Parameters<typeof reserveIntegratedTest>[1] = {
        ...host,
        read: (input) =>
          trees(
            input.source.ref === source.ref
              ? { ...web, "bun.lock": script }
              : web,
          )(input),
        eligible: () => allowed,
        verifiedJUnit: () => true,
      };
      if (fault !== "replacement")
        expect(
          (yield* reserveIntegratedTest(other, operator)).attempt?.status,
        ).toBe("reserved");
      const prepare = db.prepare.bind(db);
      let reads = 0;
      let replaced = 0;
      db.prepare = (sql) => {
        if (
          sql.startsWith("SELECT entry") &&
          ++reads === (fault === "withdrawal" ? 3 : 2)
        ) {
          if (fault === "withdrawal") allowed = false;
          else
            replaced = Number(
              other
                .prepare(
                  "UPDATE managed_tests SET entry = json_set(entry, '$.run.id', ?)",
                )
                .run("70000000-0000-4000-8000-000000000003").changes,
            );
        }
        return prepare(sql);
      };
      expect(
        (yield* Effect.flip(reserveIntegratedTest(db, operator))).phase,
      ).toBe("grant");
      expect(allowed).toBe(fault !== "withdrawal");
      expect(replaced).toBe(fault === "withdrawal" ? 0 : 1);
    }).pipe(Effect.scoped, Effect.runPromise),
);
