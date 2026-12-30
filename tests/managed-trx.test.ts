import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import {
  ManagedTRXEvidence,
  finishManagedCommand,
  finishManagedJUnit,
  finishManagedPlaywright,
  finishManagedTRX,
  finishManagedTest,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { checkTRX } from "../src/hosts/managed-trx.ts";
import { common, pin, primary } from "./inputs-fixture.ts";
import { check, setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

export type Contract<
  T extends Brand.Brand<"TRXReportDigest"> =
    typeof ManagedTRXEvidence.Type.digest,
> = T;

// Actual dotnet test --logger trx output with synthetic machine and assembly paths.
const pass = readFileSync(
  new URL("./fixtures/nunit-pass.trx.raw", import.meta.url),
);
const fail = readFileSync(
  new URL("./fixtures/nunit-fail.trx.raw", import.meta.url),
);
const encode = (text: string) => new TextEncoder().encode(text);
const path = "reports/unit.trx";
const selected = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ ...check, report: path }] },
  },
};
const current = Effect.succeed(selected);
type Host = Parameters<typeof finishManagedTRX>[1];
const otherFormats = {
  current,
  read: trees(),
  eligible: () => true,
  verifiedReport: () => true,
  verifiedJUnit: () => true,
};
const host: Host = { ...otherFormats, verifiedTRX: () => false };

const queuedPass = (value: string) =>
  pass
    .toString()
    .replace(
      'queuing="2026-12-29T03:11:39.1404980+00:00"',
      'queuing="' + value + '"',
    );
const delayed = queuedPass("2026-12-29T03:11:39.1404990+00:00");
test.each([
  [0, "pass"],
  [1, "fail"],
  [0, "delayed"],
] as const)(
  "TRX exit %i (%s) is bound to the exact approved execution and original evidence",
  (exitCode, profile) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      expect(
        (yield* Effect.flip(reserveManagedTest(db, otherFormats))).phase,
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
        durationMs: 1200,
      };
      const bytes =
        profile === "delayed" ? Buffer.from(delayed) : exitCode ? fail : pass;
      const input = { exit, path, bytes };
      const expected = { exit, path, digest: hash(bytes) };
      const signed =
        yield* Schema.decodeUnknownEffect(ManagedTRXEvidence)(expected);
      expect<unknown>(
        yield* Schema.encodeEffect(ManagedTRXEvidence)(signed),
      ).toEqual(expected);
      expect(Schema.is(ManagedTRXEvidence.fields.digest)("bad")).toBe(false);
      const trusted: Host = {
        ...host,
        verifiedTRX: (setup, actual) =>
          setup.serviceId === job.run.key.serviceId &&
          Schema.toEquivalence(ManagedTRXEvidence)(actual, signed),
      };
      const permissive = { ...host, verifiedTRX: () => true };
      const throwing: Host = {
        ...host,
        verifiedTRX: () => {
          throw new Error("verifier unavailable");
        },
      };
      const other = {
        ...input,
        bytes: encode(bytes.toString().replaceAll("runner", "another")),
      };
      for (const forged of [
        other,
        { ...input, exit: { ...exit, durationMs: 1300 } },
      ])
        expect(
          (yield* Effect.flip(finishManagedTRX(db, trusted, forged))).phase,
        ).toBe("grant");
      for (const bad of [
        { ...input, path: "other.trx" },
        { ...input, path: "reports/unit.xml" },
        { ...input, path: "reports/unit.json" },
        { ...input, path: "../unit.trx" },
        {
          ...input,
          bytes: readFileSync(
            new URL("./fixtures/junit-green.xml.raw", import.meta.url),
          ),
        },
        { ...input, bytes: encode("{}") },
        { ...input, exit: { ...exit, exitCode: 1 - exitCode } },
        {
          ...input,
          exit: {
            ...exit,
            execution: { ...exit.execution, runnerDigest: "b".repeat(64) },
          },
        },
        { ...input, bytes: bytes.subarray(0, -1) },
      ])
        expect(
          (yield* Effect.flip(finishManagedTRX(db, permissive, bad))).phase,
        ).toBe("evidence");
      const result = {
        key: job.run.key,
        head: job.run.pin.revision,
        result: exitCode ? "failed" : "passed",
        durationMs: signed.exit.durationMs,
      } as const;
      for (const bypass of [
        finishManagedCommand(db, { ...host, verified: () => true }, exit),
        finishManagedTest(db, host, { run: job.run, result }),
        finishManagedJUnit(db, otherFormats, input),
        finishManagedPlaywright(db, otherFormats, input),
      ])
        expect((yield* Effect.flip(bypass)).phase).toBe("evidence");
      let permitted = true;
      const denied: Host = {
        ...host,
        eligible: () => false,
        verifiedTRX: () => {
          throw new Error("unexpected verification");
        },
      };
      const withdrawn: Host = {
        ...host,
        eligible: () => permitted,
        verifiedTRX: () => {
          permitted = false;
          return true;
        },
      };
      for (const rejected of [host, denied, withdrawn])
        expect(
          (yield* Effect.flip(finishManagedTRX(db, rejected, input))).phase,
        ).toBe("grant");
      expect(permitted).toBe(false);
      expect(
        (yield* Effect.flip(finishManagedTRX(db, throwing, input))).phase,
      ).toBe("store");
      expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
      expect(yield* finishManagedTRX(db, trusted, input)).toEqual(result);
      const reader = yield* open(file);
      expect(
        (yield* Effect.flip(finishManagedTRX(reader, throwing, input))).phase,
      ).toBe("store");
      expect(
        (yield* Effect.flip(reserveManagedTest(reader, throwing))).phase,
      ).toBe("store");
      expect(yield* finishManagedTRX(reader, trusted, input)).toEqual(result);
      expect(
        (yield* Effect.flip(finishManagedTRX(reader, permissive, other))).phase,
      ).toBe("evidence");
      permitted = true;
      for (const rejected of [host, otherFormats, denied, withdrawn])
        expect(
          (yield* Effect.flip(reserveManagedTest(reader, rejected))).phase,
        ).toBe("grant");
      expect(permitted).toBe(false);
      expect(yield* reserveManagedTest(reader, trusted)).toMatchObject({
        status: "reused",
        origin: result,
      });
      const head = "f".repeat(40);
      const calls: string[] = [];
      const next: Host = {
        ...trusted,
        current: Effect.succeed({
          ...selected,
          catalog: { ...selected.catalog, head },
          discovery: { ...selected.discovery, head },
          registration: {
            pin: { ...pin, revision: head, changeId: "C-25" },
            contributions: [common, { ...primary, revision: head }],
          },
        }),
        eligible: (current, check) => {
          calls.push(check.action);
          return (
            current.registration.pin.revision === head &&
            check.run.pin.revision === job.run.pin.revision
          );
        },
        verifiedTRX: (current, actual) => {
          calls.push("verify");
          return (
            current.registration.pin.revision === head &&
            trusted.verifiedTRX(current, actual)
          );
        },
      };
      expect(yield* reserveManagedTest(reader, next)).toMatchObject({
        status: "reused",
        head,
        origin: result,
      });
      expect(calls).toEqual(["reuse", "verify", "reuse"]);
      expect(
        (yield* Effect.flip(finishManagedTRX(reader, next, input))).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(
          reserveManagedTest(reader, { ...next, eligible: () => false }),
        )).phase,
      ).toBe("grant");
      expect(calls).toHaveLength(3);
      const row = reader.prepare("SELECT entry FROM managed_tests").get()?.[
        "entry"
      ];
      expect(row).toContain(signed.path);
      expect(row).toContain(signed.digest);
      expect(row).not.toContain("sample.dll");
      expect(row).not.toContain("Assert.That");
      if (typeof row !== "string")
        return yield* Effect.die("expected stored receipt");
      reader
        .prepare(
          "UPDATE managed_tests SET entry=json_set(entry,'$.trxDigest',?)",
        )
        .run(hash(other.bytes));
      expect((yield* Effect.flip(reserveManagedTest(reader, next))).phase).toBe(
        "grant",
      );
      // Rebuild each damaged receipt independently. Even a permissive
      // verifier cannot turn an incomplete or crossed proof into a hit.
      const { run: origin, result: summary } = yield* Schema.decodeEffect(
        Schema.fromJsonString(Schema.JsonObject),
      )(row);
      const refused = Effect.fnUntraced(function* (
        proof: Record<string, string>,
        phase: "store" | "evidence",
      ) {
        const damaged = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({ run: origin, result: summary, ...proof });
        reader.prepare("UPDATE managed_tests SET entry=?").run(damaged);
        expect(
          (yield* Effect.flip(reserveManagedTest(reader, permissive))).phase,
        ).toBe(phase);
        expect(
          (yield* Effect.flip(finishManagedTRX(reader, permissive, input)))
            .phase,
        ).toBe(phase);
      });
      const { digest } = signed;
      const pair = { trxDigest: digest, trxPath: path };
      yield* refused({ ...pair, trxPath: "reports/other.trx" }, "evidence");
      yield* refused({ ...pair, trxPath: "reports/unit.xml" }, "store");
      yield* refused({ trxDigest: digest }, "store");
      yield* refused({ trxPath: path }, "store");
      yield* refused({}, "evidence");
      for (const fields of [
        { junitDigest: digest, junitPath: "reports/unit.xml" },
        { digest },
      ]) {
        yield* refused(fields, "evidence");
        yield* refused({ ...fields, ...pair }, "store");
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("TRX declines unknown XML, references, invalid UTF-8, partial and unbounded captures", () =>
  Effect.gen(function* () {
    const xml = pass.toString();
    for (const bytes of [
      new Uint8Array(),
      new Uint8Array([0xff, ...pass]),
      ...[
        xml.slice(1),
        xml + "\n",
        xml + xml,
        xml.replace(
          "<TestRun",
          '<!DOCTYPE TestRun [<!ENTITY x SYSTEM "file:///synthetic">]>\n<TestRun',
        ),
        xml.replace("<Results>", '<Results><xi:include href="synthetic"/>'),
        xml.replace("<Results>", "<Results><!--unverified-->"),
        xml.replaceAll("One", "X&#49;"),
        xml.replaceAll("One", "X&amp;Y"),
        xml.replaceAll("One", "X\0Y"),
        xml.replaceAll("One", "XéY"),
        xml.replace("TestRun id=", 'TestRun id="x" id='),
        xml.replace("microsoft.com", "microsoftXcom"),
        xml.replace("TeamTest/2010", "TeamTest/2006"),
        xml.replaceAll("/workspace/", "/workspace/../"),
        xml.replaceAll("runner", "r".repeat(4096)),
        xml + " ".repeat(262144),
      ].map(encode),
    ])
      expect((yield* Effect.flip(checkTRX(bytes, 0, 1200))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("TRX matches every result to its test, execution, assembly, list and completed summary", () =>
  Effect.gen(function* () {
    const xml = pass.toString();
    for (const bad of [
      xml.replace('testId="8e0eeebb', 'testId="ae0eeebb'),
      xml.replaceAll(
        "8e0eeebb-0fb4-0c4d-e06e-4dfc49160e1e",
        "5d098010-c68c-1afc-00de-6899d1172026",
      ),
      xml.replaceAll(
        "8cdc7bc0-3a9b-435e-abd8-bff850c71feb",
        "f59efc60-421e-4a7b-94ea-36d617a0e348",
      ),
      xml.replace(
        'relativeResultsDirectory="8cdc7bc0',
        'relativeResultsDirectory="7cdc7bc0',
      ),
      xml.replace('Execution id="8cdc7bc0', 'Execution id="7cdc7bc0'),
      xml.replace('TestEntry testId="8e0e', 'TestEntry testId="ae0e'),
      xml.replace('TestList name="Results', 'TestList name="Other'),
      xml.replace('testListId="8c84', 'testListId="9c84'),
      xml.replace('testType="13cd', 'testType="a3cd'),
      xml.replaceAll("Two", "One"),
      xml.replace('name="Two"', 'name="Three"'),
      xml.replace("sample.dll", "other.dll"),
      xml.replace("/Debug/sample.dll", "/Debug/other.dll"),
      xml.replace(
        "Running all tests in /workspace",
        "Running all tests in /other",
      ),
      xml.replace("2 of 2", "2 of 3"),
      xml.replace('computerName="runner"', 'computerName="other"'),
      xml.replace("executor://nunit3", "executor://other"),
      xml.replace('outcome="Completed"', 'outcome="Passed"'),
      xml.replace('executed="2"', 'executed="1"'),
      xml.replace('passed="2"', 'passed="1"'),
      xml.replace('timeout="0"', 'timeout="1"'),
      xml.replace('notExecuted="0"', 'notExecuted="1"'),
      xml.replace('outcome="Passed"', 'outcome="Failed"'),
      xml.replace(/^    <TestEntry .*?\n/m, ""),
    ])
      expect((yield* Effect.flip(checkTRX(encode(bad), 0, 1200))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("TRX requires complete matching NUnit failure details", () =>
  Effect.gen(function* () {
    const xml = fail.toString();
    for (const bad of [
      xml.replace("Expected: 3", "Expected: 2"),
      xml
        .replace("Is.EqualTo(3)", "Is.EqualTo(2)")
        .replace("Expected: 3", "Expected: 2"),
      xml.replace("Sample.Example.Two()", "Sample.Example.One()"),
      xml.replaceAll("Sample.Example.Two()", "Sample.Example.One()"),
      xml.replace('outcome="Failed">', 'outcome="Completed">'),
      xml.replace('failed="1"', 'failed="0"'),
      xml.replace(/      <Output>[\s\S]*?      <\/Output>\n/, ""),
    ])
      expect((yield* Effect.flip(checkTRX(encode(bad), 1, 1200))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("VSTest may queue up to one microsecond after creating the report", () =>
  Effect.gen(function* () {
    const xml = pass.toString();
    for (const updated of [
      queuedPass("2026-12-29T03:11:39.1404981+00:00"),
      delayed,
      delayed.replace("39.1439720", "39.1404990"),
      queuedPass("2026-12-29T03:11:40.0000000+00:00")
        .replace("39.1404980", "39.9999990")
        .replace("39.1439720", "40.0000000"),
    ]) {
      expect(updated).not.toBe(xml);
      const bytes = encode(updated);
      expect(hash(bytes)).toBe(yield* checkTRX(bytes, 0, 1800));
    }
    for (const bad of [
      queuedPass("2026-12-29T03:11:39.1404979+00:00"),
      queuedPass("2026-12-29T03:11:39.1404991+00:00"),
      queuedPass("2026-12-29T03:11:39.140499+00:00"),
      queuedPass("2026-12-29T03:11:39.1404990+00:01"),
      queuedPass("2026-02-30T03:11:39.1404990+00:00"),
      queuedPass("2026-12-29T03:11:39.1404990+00:00").replace(
        "39.1439720",
        "39.1404989",
      ),
    ])
      expect((yield* Effect.flip(checkTRX(encode(bad), 0, 913))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("TRX checks UTC ticks, serial wall time and independent elapsed measurement against the trusted exit", () =>
  Effect.gen(function* () {
    const xml = pass.toString();
    expect(hash(pass)).toBe(yield* checkTRX(pass, 0, 913));
    expect((yield* Effect.flip(checkTRX(pass, 0, 912))).phase).toBe("evidence");
    for (const bad of [
      xml.replaceAll("12-29", "02-30"),
      xml.replace("39.1404980", "39.1404981"),
      xml.replace("39.1439720", "39.1404979"),
      xml.replace("38.2317890", "38.9890611"),
      xml
        .replaceAll("39.1404980", "38.9915989")
        .replace("03:11:39", "03:11:38")
        .replace("03_11_39", "03_11_38"),
      xml
        .replace("39.1439720", "39.0006439")
        .replaceAll("39.1404980", "39.0005380"),
      xml.replace("38.9915990", "38.9890610"),
      xml
        .replace("39.0005380", "38.9915989")
        .replace("39.0006440", "38.9917049"),
      xml
        .replace("39.0005380", "38.9915990")
        .replace("39.0006440", "38.9917050")
        .replace("00.0001050", "00.0002060"),
      xml.replace("00.0025710", "00.0026381"),
      xml.replace("00.0025710", "00.0024379"),
      xml.replace("00.0025710", "00.0000000"),
      xml.replace("00.0025710", "00.00257100"),
    ])
      expect((yield* Effect.flip(checkTRX(encode(bad), 0, 1200))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("VSTest may collect results while the run is active and enumerate each section independently", () =>
  Effect.gen(function* () {
    const xml = pass.toString().replaceAll("39.1404980", "39.0005380");
    const results = xml.replace(
      /(    <UnitTestResult .*\n)(    <UnitTestResult .*\n)/,
      "$2$1",
    );
    const entries = xml.replace(
      /(    <TestEntry .*\n)(    <TestEntry .*\n)/,
      "$2$1",
    );
    const definitions = xml.replace(
      /((?:    <UnitTest name=.*\n)(?:.*\n){3})((?:    <UnitTest name=.*\n)(?:.*\n){3})/,
      "$2$1",
    );
    for (const reordered of [results, entries, definitions]) {
      expect(reordered).not.toBe(xml);
      const bytes = encode(reordered);
      expect(hash(bytes)).toBe(yield* checkTRX(bytes, 0, 1200));
    }
  }).pipe(Effect.runPromise));

test("the final TRX test retains the same drift allowance at run finish", () =>
  Effect.gen(function* () {
    const xml = pass
      .toString()
      .replaceAll("39.1404980", "39.0005380")
      .replace("39.1439720", "39.0006540");
    // The 106 us interval ends 10 us before finish. Its elapsed timer
    // can still report 50 or 100 us more than the timestamp difference.
    for (const elapsed of ["00.0001560", "00.0002060"]) {
      const report = encode(xml.replace("00.0001050", elapsed));
      expect(hash(report)).toBe(yield* checkTRX(report, 0, 1200));
    }
    for (const changed of [
      xml.replace("00.0001050", "00.0002061"),
      xml.replace("39.0006540", "39.0006439"),
    ])
      expect(
        (yield* checkTRX(encode(changed), 0, 1200).pipe(Effect.flip)).phase,
      ).toBe("evidence");
  }).pipe(Effect.runPromise));

// Expand one real passing result, definition and entry together. Keep
// each duration at one millisecond and independently identify every case.
function passing(count: number) {
  const lines = pass.toString().split("\n");
  const repeat = (from: number, until: number) =>
    Array.from({ length: count }, (_, i) => {
      const prefix = i.toString(16).padStart(6, "0");
      const tick = (ms: number) => "39." + String(ms).padStart(3, "0") + "0000";
      return lines
        .slice(from, until)
        .join("\n")
        .replaceAll("8cdc7bc0", "ab" + prefix)
        .replaceAll("8e0eeebb", "cd" + prefix)
        .replaceAll("One", "Case" + i)
        .replace("38.9890610", tick(i))
        .replace("38.9915990", tick(i + 1))
        .replace("00.0025710", "00.0010000");
    });
  return encode(
    [
      ...lines.slice(0, 7),
      ...repeat(7, 8),
      ...lines.slice(9, 11),
      ...repeat(11, 15),
      ...lines.slice(19, 21),
      ...repeat(21, 22),
      ...lines.slice(23),
    ]
      .join("\n")
      .replaceAll('="2"', '="' + count + '"')
      .replace("2 of 2", count + " of " + count),
  );
}

test("TRX accepts one through 128 tests and refuses 129 even below the byte limit", () =>
  Effect.gen(function* () {
    for (const n of [1, 128]) {
      const report = passing(n);
      expect(hash(report)).toBe(yield* checkTRX(report, 0, 1200));
    }
    const extra = passing(129);
    expect(extra.length).toBeLessThan(262144);
    expect((yield* checkTRX(extra, 0, 1200).pipe(Effect.flip)).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));

test("the TRX byte limit includes the BOM and accepts exactly 256 KiB", () =>
  Effect.gen(function* () {
    const report = passing(128);
    const spare = 262144 - report.length;
    const padded = new TextDecoder("utf-8", { ignoreBOM: true })
      .decode(report)
      .replaceAll(
        'className="',
        'className="' + "X".repeat(Math.floor(spare / 128)),
      )
      .replace('className="', 'className="' + "X".repeat(spare % 128));
    const exact = encode(padded);
    expect(exact.length).toBe(262144);
    expect(hash(exact)).toBe(yield* checkTRX(exact, 0, 1200));
    const extra = encode(padded.replace('className="', 'className="X'));
    expect(extra.length).toBe(262145);
    expect((yield* checkTRX(extra, 0, 1200).pipe(Effect.flip)).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));

test("whole-second TRX durations omit fractional ticks", () =>
  Effect.gen(function* () {
    const xml = pass
      .toString()
      .replace("38.2317890", "37.2317890")
      .replace("38.9890610", "37.9915990")
      .replace("00.0025710", "01");
    const report = encode(xml);
    expect(hash(report)).toBe(yield* checkTRX(report, 0, 2000));
    for (const duration of [
      "00",
      "02",
      "01.",
      "01.0",
      "01.000000",
      "01.0000000",
    ])
      expect(
        (yield* checkTRX(
          encode(xml.replace("00:00:01", "00:00:" + duration)),
          0,
          2000,
        ).pipe(Effect.flip)).phase,
      ).toBe("evidence");
  }).pipe(Effect.runPromise));

test("the parser resumes after an NUnit failure and accepts 128 failed cases", () =>
  Effect.gen(function* () {
    const lines = fail.toString().split("\n");
    const first = encode(
      [
        ...lines.slice(0, 7),
        ...lines.slice(8, 23),
        lines[7],
        ...lines.slice(23),
      ].join("\n"),
    );
    const block = lines.slice(9, 23).join("\n");
    const full = encode(
      new TextDecoder("utf-8", { ignoreBOM: true })
        .decode(passing(128))
        .replace(
          /^    <UnitTestResult .*testName="(Case\d+)".* \/>$/gm,
          (line: string, name: string) =>
            line.replace('outcome="Passed"', 'outcome="Failed"').slice(0, -3) +
            ">\n" +
            block.replaceAll(".Two()", "." + name + "()"),
        )
        .replace('outcome="Completed"', 'outcome="Failed"')
        .replace('passed="128" failed="0"', 'passed="0" failed="128"'),
    );
    for (const report of [first, full]) {
      expect(hash(report)).toBe(yield* checkTRX(report, 1, 1200));
      expect((yield* checkTRX(report, 0, 1200).pipe(Effect.flip)).phase).toBe(
        "evidence",
      );
    }
  }).pipe(Effect.runPromise));
