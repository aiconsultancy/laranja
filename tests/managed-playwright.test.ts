import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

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
import { common, pin, primary } from "./inputs-fixture.ts";
import { setup, trees } from "./managed-fixture.ts";
import {
  attempt,
  config,
  error,
  failed,
  failure,
  item,
  passed,
  spec,
  secondStart,
  stats,
  suite,
} from "./managed-playwright-fixture.ts";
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

test.each([0, 1] as const)(
  "trusted Playwright exit %i is bound to the exact file and reservation through reopen",
  (exitCode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const { verifiedReport: _absent, ...missingVerifier } = host;
      expect(
        (yield* Effect.flip(reserveManagedTest(db, missingVerifier))).phase,
      ).toBe("grant");
      expect(
        db.prepare("SELECT entry FROM managed_tests").get(),
      ).toBeUndefined();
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
      const trusted: Host = {
        ...host,
        verifiedReport: (setup, actual) =>
          setup.serviceId === job.run.key.serviceId &&
          Schema.toEquivalence(ManagedPlaywrightEvidence)(actual, signed),
      };
      const otherBytes = yield* bytes({
        ...report,
        config: { ...config, metadata: { ...config.metadata, changed: true } },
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
      const unavailable = {
        ...trusted,
        verifiedReport: () => {
          throw new Error("offline");
        },
      };
      expect(
        (yield* Effect.flip(finishManagedPlaywright(db, unavailable, input)))
          .phase,
      ).toBe("store");
      const refused = { ...unavailable, eligible: () => false };
      let permitted = true;
      const withdrawn = {
        ...trusted,
        eligible: () => permitted,
        verifiedReport: () => {
          permitted = false;
          return true;
        },
      };
      for (const denied of [refused, withdrawn])
        expect(
          (yield* Effect.flip(finishManagedPlaywright(db, denied, input)))
            .phase,
        ).toBe("grant");
      expect(permitted).toBe(false);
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
      const different = { ...input, bytes: otherBytes };
      expect(
        (yield* Effect.flip(
          finishManagedPlaywright(reopened, trusted, different),
        )).phase,
      ).toBe("grant");
      // Even if a host accepts the replacement, the stored digest is immutable.
      expect(
        (yield* Effect.flip(
          finishManagedPlaywright(reopened, permissive, different),
        )).phase,
      ).toBe("evidence");
      const { verifiedReport: _missing, ...legacy } = trusted;
      for (const denied of [
        host,
        legacy,
        { ...trusted, eligible: () => false },
      ])
        expect(
          (yield* Effect.flip(reserveManagedTest(reopened, denied))).phase,
        ).toBe("grant");
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, unavailable))).phase,
      ).toBe("store");
      // Reuse must enforce the same checks as completion.
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, refused))).phase,
      ).toBe("grant");
      permitted = true;
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, withdrawn))).phase,
      ).toBe("grant");
      expect(permitted).toBe(false);
      const head = "f".repeat(40);
      const next = {
        ...trusted,
        current: Effect.succeed({
          ...planned,
          choices: { ...planned.choices, head },
          catalog: { ...planned.catalog, head },
          discovery: { ...planned.discovery, head },
          registration: {
            pin: { ...pin, revision: head, changeId: "C-25" },
            contributions: [common, { ...primary, revision: head }],
          },
        }),
      };
      expect(yield* reserveManagedTest(reopened, next)).toMatchObject({
        status: "reused",
        head,
        origin: outcome,
      });
      expect(yield* reserveManagedTest(reopened, trusted)).toMatchObject({
        status: "reused",
        origin: outcome,
      });
      const stored = reopened
        .prepare("SELECT entry FROM managed_tests")
        .get()?.["entry"];
      expect(stored).toContain(signed.digest);
      expect(stored).not.toContain("private");

      reopened
        .prepare("UPDATE managed_tests SET entry=json_set(entry,'$.digest',?)")
        .run(hash(otherBytes));
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, trusted))).phase,
      ).toBe("grant");

      // This is the exact pre-intake summary-only row, with the original
      // fingerprint. Neither a broad grant nor a retry can upgrade it.
      reopened.exec(
        "UPDATE managed_tests SET entry=json_remove(entry,'$.digest')",
      );
      const prior = yield* open(file);
      expect(
        (yield* Effect.flip(reserveManagedTest(prior, refused))).phase,
      ).toBe("grant");
      expect(
        (yield* Effect.flip(reserveManagedTest(prior, permissive))).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(finishManagedPlaywright(prior, trusted, input)))
          .phase,
      ).toBe("evidence");
      expect(
        prior.prepare("SELECT entry FROM managed_tests").get()?.["entry"],
      ).not.toContain("digest");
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
    const atEnd = yield* bytes(
      withTest({
        ...item,
        results: [{ ...attempt, startTime: "2026-01-02T03:04:05.097Z" }],
      }),
    );
    expect(String(yield* checkPlaywright(atEnd, 0, 507))).toBe(hash(atEnd));
    for (const bad of [
      {},
      { ...passed, errors: [error] },
      { ...passed, suites: [] },
      { ...passed, stats: { ...stats, expected: 2 } },
      { ...passed, stats: { ...stats, skipped: 1 } },
      { ...passed, stats: { ...stats, flaky: 1 } },
      { ...passed, config: { ...config, version: "other" } },
      { ...passed, config: { ...config, workers: 2 } },
      { ...passed, config: { ...config, metadata: { actualWorkers: 2 } } },
      {
        ...passed,
        config: {
          ...config,
          projects: [{ ...config.projects[0], metadata: { actualWorkers: 2 } }],
        },
      },
      { ...passed, config: { ...config, shard: { current: 1, total: 2 } } },
      {
        ...passed,
        config: {
          ...config,
          projects: [{ ...config.projects[0], retries: 1 }],
        },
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
        { startTime: "2025-01-02T03:04:05.000Z" },
        { startTime: "2027-01-02T03:04:05.000Z" },
        { startTime: "2026-01-02T03:04:05.098Z" },
      ].map((changes) =>
        withTest({ ...item, results: [{ ...attempt, ...changes }] }),
      ),
    ])
      yield* reject(yield* bytes(bad));
    expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
  }).pipe(Effect.scoped, Effect.runPromise));

// Generated offline with the 1.59.1 JSON reporter. Only checkout paths were
// replaced. Check the original bytes without re-encoding the fixtures.
test("anonymous group, thrown string and assertion match the reporter files", () =>
  Effect.gen(function* () {
    for (const [example, code] of [
      ["passed", 0],
      ["mixed", 1],
      ["assertion", 1],
    ] as const) {
      const file = readFileSync(
        new URL(`./fixtures/playwright-${example}.json.raw`, import.meta.url),
      );
      expect(String(yield* checkPlaywright(file, code, 5000))).toBe(hash(file));
    }
    // FORCE_COLOR=1 decorates the stack in the formatted message.
    const coloured = readFileSync(
      new URL("./fixtures/playwright-coloured.json.raw", import.meta.url),
    );
    expect((yield* Effect.flip(checkPlaywright(coloured, 1, 5000))).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));

test("authenticated failures require matching errors, stack frames and locations", () =>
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
      durationMs: 5000,
    };
    const location = { file: "site.spec.ts", line: 3, column: 1 };
    const frame = "\n    at site.spec.ts:3:1";
    const raw = {
      ...error,
      stack: error.message + frame,
      location,
      snippet: "line",
    };
    const formatted = { location, message: error.message + "\n\nline" + frame };
    const details = {
      error: raw,
      errors: [formatted],
      errorLocation: location,
    };
    const submit = (changes: object) => {
      const test = {
        ...item,
        status: "unexpected",
        results: [
          {
            ...attempt,
            status: "failed",
            startTime: secondStart,
            ...details,
            ...changes,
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
    const changed = { ...location, line: 4 };
    const withStack = (frames: string) => ({
      error: { ...raw, stack: raw.message + frames },
      errors: [{ ...formatted, message: raw.message + "\n\nline" + frames }],
    });
    for (const invalid of [
      { startTime: attempt.startTime },
      { parallelIndex: 1 },
      { workerIndex: 3 },
      withStack("\n    at helper (site.spec.ts:4:1)"),
      withStack("\n    at helper (site.spec.ts:3:1"),
      ...[
        "Caused by: another error",
        "arbitrary text",
        "    at malformed",
        "    at helper (other.ts:1)",
        "    at other.ts:1:2 trailing text",
        "    at helper (other.ts:1:2) trailing text",
        "    at nested (other.ts:1:2)\nCaused by: another",
        "",
      ].map((line) => withStack(frame + "\n" + line)),

      {
        error: { value: "one" },
        errors: [{ message: "two" }],
        errorLocation: undefined,
      },
      { error: { value: "one" }, errors: [{ message: "one" }] },
      { error, errors: [error] },
      { error, errors: [{ message: "other" }], errorLocation: undefined },
      { errors: [formatted, formatted] },
      { error: { ...raw, value: "extra" } },
      { errors: [{ ...formatted, message: "other" }] },
      { errors: [{ ...formatted, location: changed }] },
      { errors: [{ message: formatted.message }] },
      { error: { ...raw, location: changed } },
      { error: { ...raw, snippet: "other" } },
      { error: { ...raw, message: "other" } },
      { error: { ...raw, stack: "other" } },
      {
        error: { ...raw, location: changed },
        errors: [{ ...formatted, location: changed }],
        errorLocation: changed,
      },
      ...[
        true,
        null,
        undefined,
        changed,
        { ...location, column: -1 },
        { ...location, file: "" },
      ].map((errorLocation) => ({ errorLocation })),
    ]) {
      expect(yield* Effect.flip(submit(invalid))).toMatchObject({
        phase: "evidence",
      });
    }
    expect((yield* reserveManagedTest(db, trusted)).status).toBe("waiting");
    const named = withStack(
      frame + "\n    at async checkValue (C:\\work\\site.spec.ts:1:2)",
    );
    expect((yield* submit(named)).result).toBe("failed");
  }).pipe(Effect.scoped, Effect.runPromise));

test("worker replacement and rounding require one consistent timeline across suites", () =>
  Effect.gen(function* () {
    const build = (
      firstFails: boolean,
      workerIndex: number,
      ...offsets: number[]
    ) => {
      const first = firstFails ? failed : spec;
      const specs = offsets.map((offset, index) => {
        const ms = String(offset).padStart(3, "0");
        const startTime = "2026-01-02T03:04:05." + ms + "Z";
        return {
          ...spec,
          title: String(index),
          id: "a".repeat(20) + "-" + String(index).padStart(20, "0"),
          tests: [
            { ...item, results: [{ ...attempt, workerIndex, startTime }] },
          ],
        };
      });
      return bytes({
        ...passed,
        stats: {
          ...stats,
          expected: specs.length + Number(!firstFails),
          unexpected: Number(firstFails),
        },
        suites: [{ ...suite, specs, suites: [{ ...suite, specs: [first] }] }],
      }).pipe(
        Effect.flatMap((data) =>
          checkPlaywright(data, firstFails ? 1 : 0, 507),
        ),
      );
    };
    // First pass occupies [0,5), first failure [5,10).
    yield* build(false, 0, 5);
    yield* build(false, 0, 4);
    yield* build(true, 1, 10);
    for (const invalid of [
      build(false, 0, 3),
      build(false, 0, 4, 8),
      build(false, 1, 5),
      build(true, 0, 10),
      build(true, 1, 8),
      build(true, 2, 10),
    ])
      expect(yield* Effect.flip(invalid)).toMatchObject({ phase: "evidence" });
  }).pipe(Effect.runPromise));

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
    const compact = {
      ...item,
      results: [{ ...attempt, duration: 0, stdout: [] }],
    };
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
