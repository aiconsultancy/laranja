import { DateTime, Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { hash } from "./import-site.ts";

export const JUnitReportDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("JUnitReportDigest"));

// Recognize a single flat Bun 1.5.0 file. Never parse generic XML, resolve
// names, expand entities or interpret report content as a file reference.
const maxCases = 256;
const declaration = '<?xml version="1.0" encoding="UTF-8"?>';
const root =
  /^<testsuites name="bun test" (tests="\d+" assertions="\d+" failures="\d+" skipped="0") time="([\d.]+)">$/;
const suite =
  /^  <testsuite name="([A-Za-z0-9_-]+\.test\.[jt]s)" file="\1" (tests="\d+" assertions="\d+" failures="\d+" skipped="0") time="([\d.]+)" hostname="[A-Za-z0-9_.-]+" timestamp="([\dTZ.:-]{24})">$/;
const testCase =
  /^    <testcase name="([A-Za-z0-9][A-Za-z0-9_. -]{0,127})" classname="" time="([\d.]+)" file="([A-Za-z0-9_.-]+)" line="([1-9]\d{0,6})" assertions="([1-9]\d{0,5})"( \/>|>)$/;
const failure =
  /^      <failure type="AssertionError" message="([^"]+)">AssertionError: \1&#10;      at ([A-Za-z0-9_.-]+):([1-9]\d{0,6}):[1-9]\d{0,6}&#10;<\/failure>$/;
const invalid = () => PlanError.make({ phase: "evidence" });

// Bun can emit nanosecond precision on Linux. A duration is below 10^15 ns.
// Bound the running sum by the suite before adding another case.
function nanos(text: string | undefined) {
  if (!text || !/^(?:0|[1-9]\d{0,5})(?:\.\d{1,9})?$/.test(text)) return;
  const [whole, fraction = ""] = text.split(".");
  return Number(whole) * 1_000_000_000 + Number(fraction.padEnd(9, "0"));
}

const comparison =
  /^expect\(received\)\.toBe\(expected\)&#10;&#10;Expected: (true|false|-?[1-9]\d{0,8}|0)&#10;Received: (true|false|-?[1-9]\d{0,8}|0)&#10;$/;
function assertion(raw: string, file: string, line: string) {
  const [, message, source, at] = failure.exec(raw) ?? [];
  // Compare the reporter's newline markers literally, without decoding.
  if (!message || source !== file || at !== line) return false;
  const values = comparison.exec(message);
  return values !== null && values[1] !== values[2];
}

function parseCase(raw: string, file: string) {
  const [, name, time, source, line, count, ending] = testCase.exec(raw) ?? [];
  const duration = nanos(time);
  if (!name || !line || !count || source !== file || duration === undefined)
    return;
  return { name, line, duration, count: Number(count), failed: ending === ">" };
}

function cases(lines: string[], file: string, limit: number) {
  const names = new Set<string>();
  let assertions = 0;
  let failures = 0;
  let elapsed = 0;
  for (let i = 3; i < lines.length - 3; i++) {
    const item = parseCase(lines[i] ?? "", file);
    if (!item || names.size >= maxCases || names.has(item.name)) return;
    names.add(item.name);
    assertions += item.count;
    elapsed += item.duration;
    if (elapsed > limit) return;
    if (item.failed) {
      if (
        !assertion(lines[i + 1] ?? "", file, item.line) ||
        lines[i + 2] !== "    </testcase>"
      )
        return;
      i += 2;
      failures++;
    }
  }
  if (names.size === 0) return;
  const totals = `tests="${names.size}" assertions="${assertions}" failures="${failures}" skipped="0"`;
  return { totals, code: failures ? 1 : 0 };
}

function envelope(text: string) {
  const lines = text.split("\n");
  if (
    // Three header lines, up to three lines per test and two closing tags plus LF.
    lines.length > 6 + maxCases * 3 ||
    lines.some((line) => line.length > 4096 || /[^ -~]/.test(line)) ||
    lines[0] !== declaration ||
    lines.at(-3) !== "  </testsuite>" ||
    lines.at(-2) !== "</testsuites>" ||
    lines.at(-1) !== ""
  )
    return;
  return lines;
}

function header(text: string) {
  const lines = envelope(text);
  if (!lines) return;
  const [, overall, runTime] = root.exec(lines[1] ?? "") ?? [];
  const [, file, grouped, suiteTime, timestamp] =
    suite.exec(lines[2] ?? "") ?? [];
  if (!file || !timestamp || overall !== grouped) return;
  const start = DateTime.make(timestamp);
  if (!Option.exists(start, (utc) => DateTime.formatIso(utc) === timestamp))
    return;
  return { lines, file, overall, runTime, suiteTime };
}

function corroborates(text: string, code: 0 | 1, durationMs: number) {
  const report = header(text);
  if (!report) return false;
  const { lines, file, overall, runTime, suiteTime } = report;
  const total = nanos(runTime);
  const elapsed = nanos(suiteTime);
  if (
    total === undefined ||
    elapsed === undefined ||
    total > durationMs * 1_000_000 ||
    elapsed > total
  )
    return false;
  const result = cases(lines, file, elapsed);
  return (
    result !== undefined && result.totals === overall && result.code === code
  );
}

export const checkJUnit = Effect.fnUntraced(function* (
  bytes: Uint8Array,
  code: 0 | 1,
  durationMs: number,
) {
  if (
    !bytes.byteLength ||
    bytes.byteLength > 262144 ||
    !Number.isSafeInteger(durationMs) ||
    durationMs < 0
  )
    return yield* invalid();
  const text = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: invalid,
  });
  if (!corroborates(text, code, durationMs)) return yield* invalid();
  return JUnitReportDigest.make(hash(text));
});
