import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { checkPlaywright } from "../src/hosts/managed-playwright.ts";
import {
  ManagedPlaywrightEvidence,
  finishManagedCommand,
  finishManagedTest,
  finishManagedPlaywright,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import mixedExample from "./fixtures/playwright-mixed.json" with { type: "json" };
import passExample from "./fixtures/playwright-passed.json" with { type: "json" };
import { pin } from "./inputs-fixture.ts";
import { setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

export type Contract<
  T extends Brand.Brand<"PlaywrightReportDigest"> =
    typeof ManagedPlaywrightEvidence.Type.digest,
> = T;

const path = "reports/browser.json";
const selected = { command: setup.execution.command, report: path };
const command = { command: selected.command, report: null };
const planned = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [command, selected] },
  },
  choices: { head: pin.revision, root: pin.root, test: selected },
};
type Host = Parameters<typeof finishManagedPlaywright>[1];
const host: Host = {
  current: Effect.succeed(planned),
  read: trees(),
  eligible: () => true,
  verifiedReport: () => false,
};
const text = (value: string) => new TextEncoder().encode(value);
const encode = Schema.encodeEffect(
  Schema.fromJsonString(Schema.Unknown, { space: 2 }),
);
const bytes = (value: unknown) => encode(value).pipe(Effect.map(text));

// Synthetic subset of a 1.59.1 JSON file, including a nested describe block.
// Attachment paths and error output are opaque, even when hostile.
const startTime = "2026-01-02T03:04:05.000Z";
const project = { id: "", name: "", repeatEach: 1, retries: 0 };
const config = {
  version: "1.59.1",
  reporter: [["json"]],
  shard: null,
  projects: [project],
};
const stats = {
  startTime,
  duration: 101.5,
  expected: 1,
  unexpected: 0,
  skipped: 0,
  flaky: 0,
};
const attempt = {
  workerIndex: 0,
  parallelIndex: 0,
  status: "passed",
  duration: 5,
  errors: [],
  stdout: [{ text: "private output" }],
  stderr: [],
  retry: 0,
  startTime,
  annotations: [],
  attachments: [],
};
const item = {
  timeout: 30000,
  annotations: [],
  expectedStatus: "passed",
  projectId: "",
  projectName: "",
  results: [attempt],
  status: "expected",
};
const location = { file: "site.spec.ts", line: 2, column: 1 };
const spec = {
  ...location,
  id: "a".repeat(20) + "-" + "b".repeat(20),
  title: "site",
  ok: true,
  tags: [],
  tests: [item],
};
const error = { message: "private error" };
const failed = {
  ...spec,
  id: "a".repeat(20) + "-" + "c".repeat(20),
  title: "login",
  ok: false,
  line: 3,
  tests: [
    {
      ...item,
      status: "unexpected",
      results: [
        {
          ...attempt,
          status: "failed",
          error,
          errors: [error],
          attachments: [
            { name: "log", contentType: "text/plain", path: "../../private" },
          ],
        },
      ],
    },
  ],
};
const suite = { ...location, title: "smoke", specs: [spec] };
const passed = { config, suites: [suite], errors: [], stats };
const failure = {
  ...passed,
  stats: { ...stats, unexpected: 1 },
  suites: [
    { ...suite, specs: [spec], suites: [{ ...suite, specs: [failed] }] },
  ],
};

test.each([0, 1] as const)(
  "trusted Playwright exit %i is bound to the exact file and reservation through reopen",
  (exitCode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const job = yield* reserveManagedTest(db, host);
      if (job.status !== "reserved") return yield* Effect.die("expected job");
      const exit = {
        run: job.run,
        execution: setup.execution,
        termination: "exited",
        exitCode,
        durationMs: 507,
      };
      const report = exitCode ? failure : passed;
      const input = { exit, path, bytes: yield* bytes(report) };
      const expected = { exit, path, digest: hash(input.bytes) };
      const signed = yield* Schema.decodeUnknownEffect(
        ManagedPlaywrightEvidence,
      )(expected);
      expect<unknown>(
        yield* Schema.encodeEffect(ManagedPlaywrightEvidence)(signed),
      ).toEqual(expected);
      expect(Schema.is(ManagedPlaywrightEvidence.fields.digest)("bad")).toBe(
        false,
      );
      const eligibleWith =
        (stored: typeof signed | undefined): Host["eligible"] =>
        (_setup, check) =>
          check.action !== "reuse" ||
          (stored !== undefined &&
            check.run.id === stored.exit.run.id &&
            check.result.durationMs === stored.exit.durationMs &&
            check.result.result ===
              (stored.exit.exitCode ? "failed" : "passed") &&
            stored.path === path &&
            stored.digest === hash(input.bytes));
      const trusted: Host = {
        ...host,
        eligible: eligibleWith(signed),
        verifiedReport: (setup, actual) =>
          setup.serviceId === job.run.key.serviceId &&
          Schema.toEquivalence(ManagedPlaywrightEvidence)(actual, signed),
      };
      const otherBytes = yield* bytes({
        ...report,
        config: { ...config, metadata: { changed: true } },
      });
      for (const forged of [
        { ...input, bytes: otherBytes },
        { ...input, exit: { ...exit, durationMs: 508 } },
        {
          ...input,
          exit: {
            ...exit,
            run: { ...job.run, id: "70000000-0000-4000-8000-000000000001" },
          },
        },
      ])
        expect(
          (yield* Effect.flip(finishManagedPlaywright(db, trusted, forged)))
            .phase,
        ).toBe("grant");
      for (const unverified of [host, { ...trusted, eligible: () => false }])
        expect(
          (yield* Effect.flip(finishManagedPlaywright(db, unverified, input)))
            .phase,
        ).toBe("grant");
      expect(
        (yield* Effect.flip(
          finishManagedCommand(db, { ...host, verified: () => true }, exit),
        )).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(
          finishManagedTest(db, trusted, {
            run: job.run,
            result: {
              key: job.run.key,
              head: job.run.pin.revision,
              result: "passed",
              durationMs: 507,
            },
          }),
        )).phase,
      ).toBe("evidence");
      expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
      const permissive = { ...host, verifiedReport: () => true };
      for (const bad of [
        { ...input, path: "other.json" },
        { ...input, path: "../browser.json" },
        { ...input, path: "report.xml" },
        { ...input, exit: { ...exit, exitCode: 1 - exitCode } },
        { ...input, exit: { ...exit, termination: "cancelled" } },
        { ...input, exit: { ...exit, durationMs: 101 } },
        {
          ...input,
          exit: {
            ...exit,
            execution: { ...exit.execution, runnerDigest: "b".repeat(64) },
          },
        },
        {
          ...input,
          exit: {
            ...exit,
            run: { ...job.run, id: "70000000-0000-4000-8000-000000000001" },
          },
        },
        { ...input, result: "passed" },
      ])
        expect(
          (yield* Effect.flip(finishManagedPlaywright(db, permissive, bad)))
            .phase,
        ).toBe("evidence");
      expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
      const outcome = yield* finishManagedPlaywright(db, trusted, input);
      expect(outcome).toEqual({
        key: job.run.key,
        head: job.run.pin.revision,
        result: exitCode ? "failed" : "passed",
        durationMs: signed.exit.durationMs,
      });
      const reopened = yield* open(file);
      expect(yield* finishManagedPlaywright(reopened, trusted, input)).toEqual(
        outcome,
      );
      expect(
        (yield* Effect.flip(finishManagedPlaywright(reopened, host, input)))
          .phase,
      ).toBe("grant");
      expect(
        (yield* Effect.flip(
          reserveManagedTest(reopened, {
            ...trusted,
            eligible: eligibleWith(undefined),
          }),
        )).phase,
      ).toBe("grant");
      expect(yield* reserveManagedTest(reopened, trusted)).toMatchObject({
        status: "reused",
        origin: outcome,
      });
      expect(
        reopened.prepare("SELECT entry FROM managed_tests").get()?.["entry"],
      ).not.toContain("private");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("ambiguous, incomplete and unsupported reports never complete a reservation", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const job = yield* reserveManagedTest(db, host);
    if (job.status !== "reserved") return yield* Effect.die("expected job");
    const exit = {
      run: job.run,
      execution: setup.execution,
      termination: "exited",
      exitCode: 0,
      durationMs: 507,
    };
    const reject = (bytes: unknown) =>
      finishManagedPlaywright(
        db,
        { ...host, verifiedReport: () => true },
        { exit, path, bytes },
      ).pipe(
        Effect.flip,
        Effect.tap((failure) =>
          Effect.sync(() => expect(failure.phase).toBe("evidence")),
        ),
      );
    const valid = yield* encode(passed);
    for (const raw of [
      undefined,
      null,
      valid,
      text(""),
      text(valid.slice(0, -1)),
      text("\ufeff" + valid),
      text(valid + "\n"),
      text(valid.replace('"ok": true', '"ok": false,\n          "ok": true')),
      text(valid.replace('"expected": 1', '"expected": 1.0000000000000000001')),
      new Uint8Array([255]),
      new Uint8Array(262145),
      text("[".repeat(5000) + "]".repeat(5000)),
    ])
      yield* reject(raw);
    const withTest = (test: unknown) => ({
      ...passed,
      suites: [{ ...suite, specs: [{ ...spec, tests: [test] }] }],
    });
    for (const bad of [
      {},
      { ...passed, errors: [error] },
      { ...passed, suites: [] },
      { ...passed, stats: { ...stats, expected: 2 } },
      { ...passed, stats: { ...stats, skipped: 1 } },
      { ...passed, stats: { ...stats, flaky: 1 } },
      { ...passed, config: { ...config, version: "other" } },
      { ...passed, config: { ...config, shard: { current: 1, total: 2 } } },
      {
        ...passed,
        config: { ...config, projects: [{ ...project, retries: 1 }] },
      },
      { ...passed, suites: [{ ...suite, specs: [] }] },
      {
        ...passed,
        suites: [{ ...suite, specs: [spec, spec] }],
        stats: { ...stats, expected: 2 },
      },
      { ...passed, suites: [{ ...suite, specs: [{ ...spec, ok: false }] }] },
      {
        ...passed,
        suites: [{ ...suite, suites: [{ ...suite, specs: [failed] }] }],
      },
      withTest({ ...item, expectedStatus: "failed" }),
      withTest({ ...item, projectId: "other" }),
      withTest({ ...item, status: "skipped" }),
      withTest({ ...item, status: "flaky" }),
      withTest({ ...item, results: [] }),
      withTest({ ...item, results: [attempt, attempt] }),
      ...["skipped", "failed", "timedOut", "interrupted"].map((status) =>
        withTest({ ...item, results: [{ ...attempt, status }] }),
      ),
      ...[
        { errors: [error] },
        { error },
        { retry: 1 },
        { duration: -1 },
        { duration: 200 },
        { startTime: "bad" },
      ].map((changes) =>
        withTest({ ...item, results: [{ ...attempt, ...changes }] }),
      ),
    ])
      yield* reject(yield* bytes(bad));
    expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));

// Generated offline with the 1.59.1 JSON reporter. Only checkout paths were
// replaced. Restore the reporter's indentation after repository formatting.
test("anonymous group and thrown string match the reporter files", () =>
  Effect.gen(function* () {
    for (const [example, code] of [
      [passExample, 0],
      [mixedExample, 1],
    ] as const) {
      const file = yield* bytes(example);
      expect(String(yield* checkPlaywright(file, code, 5000))).toBe(hash(file));
    }
  }).pipe(Effect.runPromise));

test("an authenticated failure still needs a valid error location", () =>
  Effect.gen(function* () {
    const db = yield* open(yield* database);
    const trusted = { ...host, verifiedReport: () => true };
    const job = yield* reserveManagedTest(db, trusted);
    if (job.status !== "reserved") return yield* Effect.die("expected job");
    const exit = {
      run: job.run,
      execution: setup.execution,
      termination: "exited",
      exitCode: 1,
      durationMs: 507,
    };
    const location = { file: "site.spec.ts", line: 3, column: 1 };
    const submit = (errorLocation: unknown) => {
      const test = {
        ...item,
        status: "unexpected",
        results: [
          {
            ...attempt,
            status: "failed",
            error,
            errors: [error],
            errorLocation,
          },
        ],
      };
      const report = {
        ...failure,
        suites: [{ ...suite, specs: [spec, { ...failed, tests: [test] }] }],
      };
      return bytes(report).pipe(
        Effect.flatMap((bytes) =>
          finishManagedPlaywright(db, trusted, { exit, path, bytes }),
        ),
      );
    };
    for (const invalid of [
      true,
      { ...location, column: -1 },
      { ...location, file: "" },
      null,
    ])
      expect(yield* Effect.flip(submit(invalid))).toMatchObject({
        phase: "evidence",
      });
    expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
    expect((yield* submit(location)).result).toBe("failed");
  }).pipe(Effect.scoped, Effect.runPromise));

test("otherwise valid metadata respects the exact byte and depth bounds", () =>
  Effect.gen(function* () {
    const build = (extra: unknown) =>
      bytes({ ...passed, config: { ...config, extra } });
    const size = 262144 - (yield* build("")).byteLength;
    const nest = (levels: number) =>
      Array.from({ length: levels }).reduce<unknown>((inner) => [inner], null);
    for (const extra of ["x".repeat(size), nest(30)]) {
      const file = yield* build(extra);
      expect(String(yield* checkPlaywright(file, 0, 507))).toBe(hash(file));
    }
    for (const extra of ["x".repeat(size + 1), nest(31)])
      expect(
        (yield* Effect.flip(checkPlaywright(yield* build(extra), 0, 507)))
          .phase,
      ).toBe("evidence");
  }).pipe(Effect.runPromise));

test("the spec limit is independent of the file size limit", () =>
  Effect.gen(function* () {
    const compact = { ...item, results: [{ ...attempt, stdout: [] }] };
    const build = (count: number) =>
      bytes({
        ...passed,
        stats: { ...stats, expected: count },
        suites: [
          {
            ...suite,
            specs: Array.from({ length: count }, (_, index) => ({
              ...spec,
              title: String(index),
              id: "a".repeat(20) + "-" + index.toString(16).padStart(20, "0"),
              tests: [compact],
            })),
          },
        ],
      });
    const exact = yield* build(256);
    expect(String(yield* checkPlaywright(exact, 0, 507))).toBe(hash(exact));
    const extra = yield* build(257);
    expect(extra.byteLength).toBeLessThan(262144);
    expect((yield* Effect.flip(checkPlaywright(extra, 0, 507))).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));
