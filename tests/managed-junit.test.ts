import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { type Brand, Effect, Schema } from "effect";

import { hash } from "../src/hosts/import-site.ts";
import { checkJUnit } from "../src/hosts/managed-junit.ts";
import {
  ManagedJUnitEvidence,
  finishManagedCommand,
  finishManagedJUnit,
  finishManagedPlaywright,
  finishManagedTest,
  reserveManagedTest,
} from "../src/hosts/managed-runs.ts";
import { common, pin, primary } from "./inputs-fixture.ts";
import { check, setup, trees } from "./managed-fixture.ts";
import { database, open } from "./managed-run-fixture.ts";

export type Contract<
  T extends Brand.Brand<"JUnitReportDigest"> =
    typeof ManagedJUnitEvidence.Type.digest,
> = T;

// Actual Bun 1.5.0 --reporter=junit output, replacing only the hostname.
const green = readFileSync(
  new URL("./fixtures/junit-green.xml.raw", import.meta.url),
);
const red = readFileSync(
  new URL("./fixtures/junit-red.xml.raw", import.meta.url),
);
const encode = (value: string) => new TextEncoder().encode(value);
type Host = Parameters<typeof finishManagedJUnit>[1];
const host: Host = {
  current: Effect.succeed(setup),
  read: trees(),
  eligible: () => true,
  verifiedJUnit: () => false,
};

test.each([0, 1] as const)(
  "Bun JUnit exit %i needs its own trusted evidence at finish, retry and reuse",
  (exitCode) =>
    Effect.gen(function* () {
      const file = yield* database;
      const db = yield* open(file);
      const { verifiedJUnit: _missing, ...base } = host;
      const browser = { ...base, verifiedReport: () => true };
      expect((yield* Effect.flip(reserveManagedTest(db, browser))).phase).toBe(
        "grant",
      );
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
      const path = check.report;
      const bytes = exitCode ? red : green;
      const input = { exit, path, bytes };
      const evidence = { exit, path, digest: hash(bytes) };
      const signed =
        yield* Schema.decodeUnknownEffect(ManagedJUnitEvidence)(evidence);
      expect<unknown>(
        yield* Schema.encodeEffect(ManagedJUnitEvidence)(signed),
      ).toEqual(evidence);
      expect(Schema.is(ManagedJUnitEvidence.fields.digest)("bad")).toBe(false);
      const trusted: Host = {
        ...host,
        verifiedJUnit: (setup, actual) =>
          setup.serviceId === job.run.key.serviceId &&
          Schema.toEquivalence(ManagedJUnitEvidence)(actual, signed),
      };
      const permissive = { ...host, verifiedJUnit: () => true };
      for (const bad of [
        { ...input, path: "other.xml" },
        { ...input, path: "../unit.xml" },
        { ...input, path: "other.json" },
        { ...input, exit: { ...exit, exitCode: 1 - exitCode } },
        { ...input, exit: { ...exit, termination: "cancelled" } },
        {
          ...input,
          exit: {
            ...exit,
            execution: { ...exit.execution, runnerDigest: "b".repeat(64) },
          },
        },
        { ...input, bytes: undefined },
        { ...input, bytes: bytes.subarray(0, -1) },
      ])
        expect(
          (yield* Effect.flip(finishManagedJUnit(db, permissive, bad))).phase,
        ).toBe("evidence");
      expect(
        (yield* Effect.flip(finishManagedPlaywright(db, browser, input))).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(
          finishManagedCommand(db, { ...host, verified: () => true }, exit),
        )).phase,
      ).toBe("evidence");
      const result = {
        key: job.run.key,
        head: job.run.pin.revision,
        result: exitCode ? "failed" : "passed",
        durationMs: signed.exit.durationMs,
      } as const;
      expect(
        (yield* Effect.flip(
          finishManagedTest(db, trusted, { run: job.run, result }),
        )).phase,
      ).toBe("evidence");

      const other = {
        ...input,
        bytes: encode(
          bytes.toString().replace('hostname="runner"', 'hostname="other"'),
        ),
      };
      for (const forged of [
        other,
        { ...input, exit: { ...exit, durationMs: 508 } },
      ])
        expect(
          (yield* Effect.flip(finishManagedJUnit(db, trusted, forged))).phase,
        ).toBe("grant");
      let permitted = true;
      const refused: Host = {
        ...host,
        eligible: () => false,
        verifiedJUnit: () => {
          throw new Error("unexpected provenance check");
        },
      };
      const withdrawn: Host = {
        ...host,
        eligible: () => permitted,
        verifiedJUnit: () => {
          permitted = false;
          return true;
        },
      };
      for (const denied of [host, refused, withdrawn])
        expect(
          (yield* Effect.flip(finishManagedJUnit(db, denied, input))).phase,
        ).toBe("grant");
      expect(permitted).toBe(false);
      expect((yield* reserveManagedTest(db, host)).status).toBe("waiting");
      expect(yield* finishManagedJUnit(db, trusted, input)).toEqual(result);
      const reopened = yield* open(file);
      expect(yield* finishManagedJUnit(reopened, trusted, input)).toEqual(
        result,
      );
      expect(
        (yield* Effect.flip(finishManagedJUnit(reopened, permissive, other)))
          .phase,
      ).toBe("evidence");
      permitted = true;
      for (const denied of [browser, host, refused, withdrawn])
        expect(
          (yield* Effect.flip(reserveManagedTest(reopened, denied))).phase,
        ).toBe("grant");
      expect(permitted).toBe(false);
      expect(yield* reserveManagedTest(reopened, trusted)).toMatchObject({
        status: "reused",
        origin: result,
      });
      const head = "f".repeat(40);
      const calls: string[] = [];
      const next: Host = {
        ...trusted,
        current: Effect.succeed({
          ...setup,
          catalog: { ...setup.catalog, head },
          discovery: { ...setup.discovery, head },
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
        verifiedJUnit: (current, actual) => {
          calls.push("verify");
          return (
            current.registration.pin.revision === head &&
            trusted.verifiedJUnit(current, actual)
          );
        },
      };
      expect(yield* reserveManagedTest(reopened, next)).toMatchObject({
        status: "reused",
        head,
        origin: result,
      });
      expect(calls).toEqual(["reuse", "verify", "reuse"]);
      const stored = reopened
        .prepare("SELECT entry FROM managed_tests")
        .get()?.["entry"];
      expect(stored).toContain(signed.path);
      expect(stored).toContain(signed.digest);
      expect(stored).not.toContain("runner.test.ts");
      expect(stored).not.toContain("AssertionError");
      if (typeof stored !== "string")
        return yield* Effect.die("expected stored receipt");
      reopened.exec(
        "UPDATE managed_tests SET entry=json_set(entry,'$.junitPath','reports/other.xml')",
      );
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, permissive))).phase,
      ).toBe("evidence");
      expect(
        (yield* Effect.flip(finishManagedJUnit(reopened, permissive, input)))
          .phase,
      ).toBe("evidence");
      for (const column of ["$.junitPath", "$.junitDigest"]) {
        reopened
          .prepare("UPDATE managed_tests SET entry=json_remove(?,?)")
          .run(stored, column);
        expect(
          (yield* Effect.flip(reserveManagedTest(reopened, trusted))).phase,
        ).toBe("store");
        expect(
          (yield* Effect.flip(finishManagedJUnit(reopened, trusted, input)))
            .phase,
        ).toBe("store");
      }
      reopened.prepare("UPDATE managed_tests SET entry=?").run(stored);
      reopened
        .prepare(
          "UPDATE managed_tests SET entry=json_set(entry,'$.junitDigest',?)",
        )
        .run(hash(other.bytes));
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, trusted))).phase,
      ).toBe("grant");
      reopened
        .prepare("UPDATE managed_tests SET entry=json_set(entry,'$.digest',?)")
        .run(signed.digest);
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, browser))).phase,
      ).toBe("grant");
      expect(
        (yield* Effect.flip(reserveManagedTest(reopened, trusted))).phase,
      ).toBe("store");
      for (const column of ["$.junitDigest", "$.digest"]) {
        reopened
          .prepare(
            "UPDATE managed_tests SET entry=json_remove(entry,?,'$.junitPath')",
          )
          .run(column);
        expect(
          (yield* Effect.flip(
            reserveManagedTest(reopened, { ...browser, ...permissive }),
          )).phase,
        ).toBe("evidence");
        expect(
          (yield* Effect.flip(finishManagedJUnit(reopened, trusted, input)))
            .phase,
        ).toBe("evidence");
      }
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("JUnit requires a single complete report without XML extensions or references", () =>
  Effect.gen(function* () {
    const xml = green.toString();
    for (const text of [
      "",
      "\uFEFF" + xml,
      xml.replace("UTF-8", "us-ascii"),
      xml.replaceAll("\n", "\r\n"),
      xml
        .replace(
          "<testsuites",
          '<!DOCTYPE testsuites [<!ENTITY x SYSTEM "file:///synthetic">]>\n<testsuites',
        )
        .replace("passes", "&x;"),
      xml.replace(
        "<testsuites",
        '<?xml-stylesheet href="synthetic"?>\n<testsuites',
      ),
      xml.replace(
        "  </testsuite>",
        '    <xi:include href="synthetic"/>\n  </testsuite>',
      ),
      xml.replace("passes", "a&#10;b"),
      xml.replace("passes", "a&amp;b"),
      xml.replace("passes", "a<testcase"),
      xml.replace("passes", "a\0b"),
      xml.replace("passes", "aé"),
      xml.replace("passes", 'a" name="b'),
      xml.replace("passes", "a".repeat(129)),
      xml.replace('hostname="runner"', 'hostname="' + "a".repeat(4096) + '"'),
      xml.replace("</testsuite>", "<!--tail-->"),
      xml + xml,
    ])
      expect((yield* Effect.flip(checkJUnit(encode(text), 0, 100))).phase).toBe(
        "evidence",
      );
    expect(
      (yield* Effect.flip(checkJUnit(new Uint8Array([0xff, ...green]), 0, 100)))
        .phase,
    ).toBe("evidence");
  }).pipe(Effect.runPromise));

test("Linux Bun durations retain every nanosecond at the command, suite and case limits", () =>
  Effect.gen(function* () {
    const exact = green
      .toString()
      .replace("0.008101", "0.001000000")
      .replace("0.001494", "0.000999999")
      .replace("0.000037", "0.000999998")
      .replace("0.000027", "0.000000001");
    expect(hash(exact)).toBe(yield* checkJUnit(encode(exact), 0, 1));
    for (const invalid of [
      exact.replace("0.001000000", "0.001000001"),
      exact.replace("0.000999999", "0.001000001"),
      exact.replace("0.000000001", "0.000000002"),
      exact.replace("0.000000001", "0.0000000001"),
      exact.replace("0.000999999", "0.0009999990"),
    ])
      expect(
        (yield* Effect.flip(checkJUnit(encode(invalid), 0, 1))).phase,
      ).toBe("evidence");
  }).pipe(Effect.runPromise));

test("JUnit corroborates tests, assertions, skipped cases, failures, locations and duration", () =>
  Effect.gen(function* () {
    const xml = green.toString();
    for (const text of [
      xml.replace("passes", "follows"),
      xml.replace('file="runner.test.ts"', 'file="other.test.ts"'),
      xml.replaceAll('tests="2"', 'tests="3"'),
      xml.replace('tests="2"', 'tests="1"'),
      xml.replaceAll('assertions="2"', 'assertions="1"'),
      xml.replace('assertions="1"', 'assertions="0"'),
      xml.replaceAll('skipped="0"', 'skipped="1"'),
      xml.replaceAll('failures="0"', 'failures="1"'),
      xml.replace('failures="0"', 'failures="0" errors="1"'),
      xml.replace('line="2"', 'line="0"'),
      xml.replace("12-29", "02-30"),
      xml.replace("0.008101", "NaN"),
      xml.replace("0.008101", "0.0081011234"),
      xml.replace("0.008101", "0.001493"),
      xml.replace("0.001494", "0.000063"),
    ])
      expect((yield* Effect.flip(checkJUnit(encode(text), 0, 100))).phase).toBe(
        "evidence",
      );
    expect((yield* Effect.flip(checkJUnit(green, 0, 8))).phase).toBe(
      "evidence",
    );
    expect(hash(green)).toBe(yield* checkJUnit(green, 0, 9));
    const failed = red.toString();
    for (const text of [
      failed.replaceAll('failures="1"', 'failures="0"'),
      failed.replace(/^      <failure.*\n/m, ""),
      failed.replace('type="AssertionError"', 'type="Error"'),
      failed.replace("Expected: 2", "Expected: 3"),
      failed.replaceAll("Received: 1", "Received: 2"),
      failed.replaceAll("Received: 1", "Received: &x;"),
      failed.replace("runner.test.ts:4", "other.test.ts:4"),
      failed.replace(":4:33", ":3:33"),
      failed.replace(":4:33", ":4:0"),
      failed.replace(":4:33", ":4:33&#10;at other.ts:5:33"),
    ])
      expect((yield* Effect.flip(checkJUnit(encode(text), 1, 100))).phase).toBe(
        "evidence",
      );
  }).pipe(Effect.runPromise));

test("JUnit accepts one through 256 named cases", () =>
  Effect.gen(function* () {
    for (const count of [0, 1, 256, 257]) {
      const lines = green.toString().split("\n");
      const cases = Array.from(
        { length: count },
        (_, i) =>
          '    <testcase name="case ' +
          i +
          '" classname="" time="0.000001" file="runner.test.ts" line="' +
          (i + 2) +
          '" assertions="1" />',
      );
      lines.splice(3, 2, ...cases);
      const bytes = encode(
        lines
          .join("\n")
          .replaceAll(
            'tests="2" assertions="2"',
            'tests="' + count + '" assertions="' + count + '"',
          ),
      );
      if (count === 0 || count > 256)
        expect((yield* Effect.flip(checkJUnit(bytes, 0, 100))).phase).toBe(
          "evidence",
        );
      else expect(hash(bytes)).toBe(yield* checkJUnit(bytes, 0, 100));
    }
  }).pipe(Effect.runPromise));

test("a real Bun retry with exit 0 and a flaky failure is not a clean pass", () =>
  Effect.gen(function* () {
    const bytes = readFileSync(
      new URL("./fixtures/junit-retry.xml.raw", import.meta.url),
    );
    expect((yield* Effect.flip(checkJUnit(bytes, 0, 100))).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));

test("the JUnit byte cap rejects an otherwise valid report one byte over 256 KiB", () =>
  Effect.gen(function* () {
    const lines = red.toString().split("\n");
    const failure = lines
      .slice(5, 8)
      .join("\n")
      .replace("0.000358", "0.000001")
      .replaceAll("Expected: 2", "Expected: 222222222")
      .replaceAll("Received: 1", "Received: 111111111");
    const cases = Array.from({ length: 256 }, (_, i) =>
      failure
        .replace('name="fails"', 'name="' + String(i).padEnd(128, "a") + '"')
        .replace('line="4"', 'line="' + (1000 + i) + '"')
        .replace(":4:33", ":" + (1000 + i) + ":33"),
    );
    lines.splice(3, 5, ...cases);
    const report = lines
      .join("\n")
      .replaceAll("runner.test.ts", "r".repeat(247) + ".test.ts")
      .replaceAll(
        'tests="3" assertions="3" failures="1"',
        'tests="256" assertions="256" failures="256"',
      );
    // Trim only one name. Both captures have the same valid cases.
    const exact = report.replace("a".repeat(report.length - 262144), "");
    const allowed = encode(exact);
    const over = encode(
      exact.replace('hostname="runner"', 'hostname="runner1"'),
    );
    expect(allowed.byteLength).toBe(262144);
    expect(over.byteLength).toBe(262145);
    expect(hash(allowed)).toBe(yield* checkJUnit(allowed, 1, 100));
    expect((yield* Effect.flip(checkJUnit(over, 1, 100))).phase).toBe(
      "evidence",
    );
  }).pipe(Effect.runPromise));
