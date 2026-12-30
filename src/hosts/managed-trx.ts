import { DateTime, Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { hash } from "./import-site.ts";

export const TRXReportDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("TRXReportDigest"));

const invalid = () => PlanError.make({ phase: "evidence" });
const list = "8c84fa94-04c1-424b-9868-57a2d4851a1d";
const loaded = "19431567-8539-422a-85d7-44ee4e166bda";
const testType = "13cdc9d9-ddb5-4fa4-a97d-d965ccfc6d4b";
const maxTests = 128;
const failureLines = 14;
const driftTicks = 1000n;
const maxQueueDelayTicks = 10n;
const guid = /^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/;
const root =
  /^<TestRun id="([a-f0-9-]+)" name="@([A-Za-z0-9._-]+) ([\d :-]{19})" xmlns="http:\/\/microsoft\.com\/schemas\/VisualStudio\/TeamTest\/2010">$/;
const times =
  /^  <Times creation="([^"]+)" queuing="([^"]+)" start="([^"]+)" finish="([^"]+)" \/>$/;
const settings = /^  <TestSettings name="default" id="([a-f0-9-]+)">$/;
const result =
  /^    <UnitTestResult executionId="([a-f0-9-]+)" testId="([a-f0-9-]+)" testName="([A-Za-z_]\w{0,127})" computerName="([A-Za-z0-9._-]+)" duration="([^"]+)" startTime="([^"]+)" endTime="([^"]+)" testType="13cdc9d9-ddb5-4fa4-a97d-d965ccfc6d4b" outcome="(Passed|Failed)" testListId="8c84fa94-04c1-424b-9868-57a2d4851a1d" relativeResultsDirectory="\1"( \/>|>)$/;
const method =
  /^      <TestMethod codeBase="((?:\/[A-Za-z0-9_][\w.-]*)+\.dll)" adapterTypeName="executor:\/\/nunit3testexecutor\/" className="([A-Za-z_]\w*(?:\.[A-Za-z_]\w*)*)" name="(\w+)" \/>$/;
const message =
  /^          <Message>  Assert\.That\((0|-?[1-9]\d{0,8}), Is\.EqualTo\((0|-?[1-9]\d{0,8})\)\)$/;

// Compare UTC instants and elapsed times in .NET ticks (100 ns).
function instant(raw: string | undefined) {
  if (
    !raw ||
    raw.startsWith("0000") ||
    !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{7}\+00:00$/.test(raw)
  )
    return;
  const iso = raw.slice(0, 23) + "Z";
  const utc = DateTime.make(iso);
  if (Option.isNone(utc) || DateTime.formatIso(utc.value) !== iso) return;
  return (
    BigInt(DateTime.toEpochMillis(utc.value)) * 10000n +
    BigInt(raw.slice(23, 27))
  );
}

function interval(
  time: string | undefined,
  from: string | undefined,
  until: string | undefined,
) {
  const start = instant(from);
  const end = instant(until);
  if (
    !time ||
    start === undefined ||
    end === undefined ||
    end <= start ||
    time.endsWith(".0000000") ||
    !/^00:[0-5]\d:[0-5]\d(?:\.\d{7})?$/.test(time)
  )
    return;
  const duration =
    (BigInt(time.slice(3, 5)) * 60n + BigInt(time.slice(6, 8))) * 10000000n +
    (time.length === 8 ? 0n : BigInt(time.slice(9)));
  // NUnit times the test separately from its wall-clock stamps.
  const skew = end - start - duration;
  if (duration === 0n || skew < -driftTicks || skew > driftTicks) return;
  return { start, end, duration };
}

function header(lines: string[], durationMs: number) {
  const [, run, machine, stamp] = root.exec(lines[1] ?? "") ?? [];
  const [, config] = settings.exec(lines[3] ?? "") ?? [];
  if (!run || !machine || !stamp || !config) return;
  if (
    lines[0] !== '\uFEFF<?xml version="1.0" encoding="utf-8"?>' ||
    lines[4] !==
      `    <Deployment runDeploymentRoot="_${machine}_${stamp.replace(/[ :]/g, "_")}" />` ||
    lines[5] !== "  </TestSettings>" ||
    lines[6] !== "  <Results>"
  )
    return;
  const timing = windowForRun(lines[2] ?? "", stamp, durationMs);
  if (!timing) return;
  return { run, machine, config, ...timing };
}

// The logger can create the TRX record while later tests are still running.
function windowForRun(raw: string, stamp: string, durationMs: number) {
  const [, recorded, queue, from, until] = times.exec(raw) ?? [];
  if (!recorded || stamp !== recorded.slice(0, 19).replace("T", " ")) return;
  const start = instant(from);
  const created = instant(recorded);
  const queued = instant(queue);
  const finish = instant(until);
  if (
    start === undefined ||
    created === undefined ||
    finish === undefined ||
    start >= created ||
    queued === undefined ||
    // The pinned logger can sample queuing one microsecond later.
    queued < created ||
    queued - created > maxQueueDelayTicks ||
    queued > finish ||
    finish - start > BigInt(durationMs) * 10000n
  )
    return;
  return { start, created, finish };
}

function parseTest(raw: string, machine: string) {
  const [, execution, id, name, computer, time, from, until, outcome, ending] =
    result.exec(raw) ?? [];
  const timing = interval(time, from, until);
  const failed = outcome === "Failed";
  if (
    !timing ||
    !execution ||
    !id ||
    !name ||
    computer !== machine ||
    failed !== (ending === ">")
  )
    return;
  return { ...timing, execution, id, name, failed };
}

type Test = NonNullable<ReturnType<typeof parseTest>>;

function failure(lines: string[], index: number, fullName: string) {
  const [, actual, expected] = message.exec(lines[index + 2] ?? "") ?? [];
  if (!actual || !expected || actual === expected) return false;
  return (
    lines.slice(index, index + failureLines).join("\n") ===
    `      <Output>
        <ErrorInfo>
          <Message>  Assert.That(${actual}, Is.EqualTo(${expected}))
  Expected: ${expected}
  But was:  ${actual}
</Message>
          <StackTrace>   at ${fullName}()

1)    at ${fullName}()

</StackTrace>
        </ErrorInfo>
      </Output>
    </UnitTestResult>`
  );
}

function summary(assembly: string, count: number, failed: number) {
  return `  </TestEntries>
  <TestLists>
    <TestList name="Results Not in a List" id="${list}" />
    <TestList name="All Loaded Results" id="${loaded}" />
  </TestLists>
  <ResultSummary outcome="${failed ? "Failed" : "Completed"}">
    <Counters total="${count}" executed="${count}" passed="${count - failed}" failed="${failed}" error="0" timeout="0" aborted="0" inconclusive="0" passedButRunAborted="0" notRunnable="0" notExecuted="0" disconnected="0" warning="0" completed="0" inProgress="0" pending="0" />
    <Output>
      <StdOut>NUnit Adapter 5.1.0.0: Test execution started
Running all tests in ${assembly}
   NUnit3TestExecutor discovered ${count} of ${count} NUnit test cases using Current Discovery mode, Non-Explicit run
NUnit Adapter 5.1.0.0: Test execution complete
</StdOut>
    </Output>
  </ResultSummary>
</TestRun>`;
}

function sections(lines: string[]) {
  const end = lines.indexOf("  </Results>");
  const entries = lines.indexOf("  <TestEntries>");
  const definitions = end + 2;
  const count = (entries - 1 - definitions) / 4;
  if (
    end < 8 ||
    lines[end + 1] !== "  <TestDefinitions>" ||
    lines[entries - 1] !== "  </TestDefinitions>" ||
    !Number.isInteger(count) ||
    count < 1 ||
    count > maxTests
  )
    return;
  return { end, definitions, count, entries: entries + 1 };
}

type Layout = NonNullable<ReturnType<typeof sections>>;
type Header = NonNullable<ReturnType<typeof header>>;

// VSTest can enumerate each collection in a different order. Join by
// unique method name, then require matching test and execution IDs.
function references(lines: string[], { count, definitions, entries }: Layout) {
  const sources = new Map<string, { className: string; index: number }>();
  let assembly: string | undefined;
  for (let i = 0; i < count; i++) {
    const index = definitions + i * 4;
    const [, path, className, name] = method.exec(lines[index + 2] ?? "") ?? [];
    if (!path || !className || !name || sources.has(name)) return;
    assembly ??= path;
    if (path !== assembly || lines[index + 3] !== "    </UnitTest>") return;
    sources.set(name, { className, index });
  }
  if (!assembly) return;
  return {
    assembly,
    sources,
    entries: new Set(lines.slice(entries, entries + count)),
  };
}

function matchTest(
  lines: string[],
  { assembly, sources, entries }: NonNullable<ReturnType<typeof references>>,
  { name, id, execution }: Test,
) {
  const source = sources.get(name);
  if (
    !source ||
    lines[source.index] !==
      `    <UnitTest name="${name}" storage="${assembly.toLowerCase()}" id="${id}">` ||
    lines[source.index + 1] !== `      <Execution id="${execution}" />` ||
    !entries.delete(
      `    <TestEntry testId="${id}" executionId="${execution}" testListId="${list}" />`,
    )
  )
    return;
  sources.delete(name);
  return source.className + "." + name;
}

function readTests(lines: string[], layout: Layout, machine: string) {
  const refs = references(lines, layout);
  if (!refs) return;
  const tests: Test[] = [];
  let index = 7;
  while (tests.length < layout.count) {
    const test = parseTest(lines[index++] ?? "", machine);
    if (!test) return;
    const fullName = matchTest(lines, refs, test);
    if (!fullName) return;
    if (test.failed) {
      if (!failure(lines, index, fullName)) return;
      index += failureLines;
    }
    tests.push(test);
  }
  if (index !== layout.end) return;
  return { tests, assembly: refs.assembly };
}

function distinct({ run, config }: Header, tests: Test[]) {
  const ids = [
    list,
    loaded,
    testType,
    run,
    config,
    ...tests.flatMap((test) => [test.id, test.execution]),
  ];
  return (
    ids.every(
      (id) => guid.test(id) && id !== "00000000-0000-0000-0000-000000000000",
    ) && new Set(ids).size === ids.length
  );
}

function serial({ start, created, finish }: Header, tests: Test[]) {
  let previous = start;
  let occupied = start;
  const ordered = tests.toSorted((a, b) => Number(a.start - b.start));
  if (!ordered[0] || ordered[0].end > created) return false;
  for (const test of ordered) {
    if (test.start < previous || test.end > finish) return false;
    previous = test.end;
    // Carry any excess forward so measurement drift cannot accumulate.
    occupied = (occupied > test.start ? occupied : test.start) + test.duration;
    // The recorded end must fit the run. Only the independent elapsed
    // estimate can cross that boundary by the same drift allowance.
    if (occupied > test.end + driftTicks) return false;
  }
  return true;
}

function corroborates(lines: string[], code: 0 | 1, durationMs: number) {
  const run = header(lines, durationMs);
  const layout = sections(lines);
  if (!run || !layout) return false;
  const batch = readTests(lines, layout, run.machine);
  if (!batch || !distinct(run, batch.tests) || !serial(run, batch.tests))
    return false;
  const failures = batch.tests.filter((test) => test.failed).length;
  return (
    code === (failures ? 1 : 0) &&
    lines.slice(layout.entries + layout.count).join("\n") ===
      summary(batch.assembly, layout.count, failures)
  );
}

// Match the pinned adapter's exact output. No XML reader, resolution of
// references, opening paths, or interpretation of adapter output.
export const checkTRX = Effect.fnUntraced(function* (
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
  const lines = text.split("\n");
  if (
    // Header, section delimiters and summary plus six lines per passing test.
    lines.length > 27 + maxTests * (6 + failureLines) ||
    /[^\n -~]|&/.test(text.slice(1)) ||
    lines.some((line) => line.length > 4096) ||
    !corroborates(lines, code, durationMs)
  )
    return yield* invalid();
  return TRXReportDigest.make(hash(text));
});
