import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import {
  CandidatePin,
  ManagedReportPath,
  PlanError,
} from "../preview-plan/index.ts";
import { checkJUnit, JUnitReportDigest } from "./managed-junit.ts";
import {
  checkPlaywright,
  PlaywrightReportDigest,
} from "./managed-playwright.ts";
import {
  ManagedExecution,
  type ManagedTestHost,
  ManagedTestResult,
  type ManagedTestSetup,
  prepareManagedTest,
} from "./managed-results.ts";
import { checkTRX, TRXReportDigest } from "./managed-trx.ts";

export const ManagedRun = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)).pipe(Schema.brand("ManagedRunId")),
  key: ManagedTestResult.fields.key,
  pin: CandidatePin,
});
const Report = Schema.Struct({
  run: ManagedRun,
  result: ManagedTestResult,
});
// Only for trusted jobs where zero means success and one means a verified
// test failure. A shell status alone cannot establish normal termination.
export const ManagedCommandExit = Schema.Struct({
  run: ManagedRun,
  execution: ManagedExecution,
  termination: Schema.Literal("exited"),
  exitCode: Schema.Literals([0, 1]),
  durationMs: ManagedTestResult.fields.durationMs,
});
const jsonPath = ManagedReportPath.check(Schema.isPattern(/\.json$/));
const xmlPath = ManagedReportPath.check(Schema.isPattern(/\.xml$/));
const trxPath = ManagedReportPath.check(Schema.isPattern(/\.trx$/));
const PlaywrightInput = Schema.Struct({
  exit: ManagedCommandExit,
  path: jsonPath,
  bytes: Schema.Uint8Array,
});
const JUnitInput = Schema.Struct({ ...PlaywrightInput.fields, path: xmlPath });
const TRXInput = Schema.Struct({ ...PlaywrightInput.fields, path: trxPath });
export const ManagedPlaywrightEvidence = Schema.Struct({
  exit: ManagedCommandExit,
  path: jsonPath,
  digest: PlaywrightReportDigest,
});
export const ManagedJUnitEvidence = Schema.Struct({
  exit: ManagedCommandExit,
  path: xmlPath,
  digest: JUnitReportDigest,
});

export const ManagedTRXEvidence = Schema.Struct({
  exit: ManagedCommandExit,
  path: trxPath,
  digest: TRXReportDigest,
});

type CommandExit = typeof ManagedCommandExit.Type;
type Run = typeof ManagedRun.Type;
type Result = typeof ManagedTestResult.Type;
type Check =
  | { readonly action: "reserve" | "wait"; readonly run: Run }
  | {
      readonly action: "finish" | "reuse";
      readonly run: Run;
      readonly result: Result;
    };
type VerifyReport<Evidence> = (
  setup: typeof ManagedTestSetup.Type,
  evidence: Evidence,
) => boolean;
type Host = Pick<typeof ManagedTestHost.Service, "current" | "read"> & {
  readonly verifiedReport?: VerifyReport<typeof ManagedPlaywrightEvidence.Type>;
  readonly verifiedJUnit?: VerifyReport<typeof ManagedJUnitEvidence.Type>;
  readonly verifiedTRX?: VerifyReport<typeof ManagedTRXEvidence.Type>;
  // A trusted synchronous gate under the host's policy and registration
  // fence. Verify the origin even when the requesting pin has changed.
  readonly eligible: (
    setup: typeof ManagedTestSetup.Type,
    check: Check,
  ) => boolean;
};

type CommandHost = Host & {
  readonly verified: (
    setup: typeof ManagedTestSetup.Type,
    exit: CommandExit,
  ) => boolean;
};
type PlaywrightHost = Host & Required<Pick<Host, "verifiedReport">>;
type JUnitHost = Host & Required<Pick<Host, "verifiedJUnit">>;
type TRXHost = Host & Required<Pick<Host, "verifiedTRX">>;
const sameExecution = Schema.toEquivalence(ManagedExecution);
const strict = { onExcessProperty: "error" } as const;
const sameKey = Schema.toEquivalence(ManagedRun.fields.key);
const samePin = Schema.toEquivalence(CandidatePin);
type Capture = {
  readonly path: typeof ManagedReportPath.Type;
  readonly proof:
    | { readonly digest: typeof PlaywrightReportDigest.Type }
    | {
        readonly junitDigest: typeof JUnitReportDigest.Type;
        readonly junitPath: typeof xmlPath.Type;
      }
    | {
        readonly trxDigest: typeof TRXReportDigest.Type;
        readonly trxPath: typeof trxPath.Type;
      };
};
const StoredEntry = Schema.Struct({
  run: ManagedRun,
  result: Schema.NullOr(ManagedTestResult),
  digest: Schema.optionalKey(PlaywrightReportDigest),
  junitDigest: Schema.optionalKey(JUnitReportDigest),
  junitPath: Schema.optionalKey(xmlPath),
  trxDigest: Schema.optionalKey(TRXReportDigest),
  trxPath: Schema.optionalKey(trxPath),
});
const digestCount = ({
  digest,
  junitDigest,
  trxDigest,
}: typeof StoredEntry.Type) =>
  [digest, junitDigest, trxDigest].filter(Boolean).length;
const Stored = Schema.fromJsonString(
  StoredEntry.check(
    Schema.makeFilter(
      ({ junitDigest, junitPath, trxDigest, trxPath }) =>
        (junitDigest === undefined) === (junitPath === undefined) &&
        (trxDigest === undefined) === (trxPath === undefined),
    ),
    Schema.makeFilter((entry) => digestCount(entry) <= (entry.result ? 1 : 0)),
  ),
);
const encode = (entry: typeof Stored.Type) =>
  Option.getOrThrow(Schema.encodeOption(Stored)(entry));
const decode = Schema.decodeUnknownOption(Stored, strict);
const sameScope = Schema.toEquivalence(CandidatePin.fields.scope);
const invalid = () => PlanError.make({ phase: "evidence" });
const denied = () => PlanError.make({ phase: "grant" });
const store = <A>(db: DatabaseSync, action: () => A) =>
  Effect.try({
    try: () => {
      const sync = db.prepare("PRAGMA main.synchronous").get()?.["synchronous"];
      const mode = db.prepare("PRAGMA main.journal_mode").get()?.[
        "journal_mode"
      ];
      if (
        db.isTransaction !== false ||
        sync !== 3 ||
        mode !== "delete" ||
        db.prepare("PRAGMA fullfsync").get()?.["fullfsync"] !== 1
      )
        throw new Error("durable autocommit connection required");
      return action();
    },
    catch: () => PlanError.make({ phase: "store" }),
  });

// Provision once on a new, empty operator-owned database. Reopening never
// creates or clears a table. Losing it requires manual reconciliation.
export const initializeManagedRuns = (db: DatabaseSync) =>
  store(db, () =>
    db.exec(
      "CREATE TABLE main.managed_tests (fingerprint TEXT PRIMARY KEY, entry TEXT NOT NULL) STRICT",
    ),
  );

function read(db: DatabaseSync, key: Run["key"]) {
  const row = db
    .prepare("SELECT entry FROM main.managed_tests WHERE fingerprint = ?")
    .get(key.fingerprint);
  if (!row) return;
  const bytes = row["entry"];
  const entry = Option.getOrThrow(decode(bytes));
  const { run, result } = entry;
  if (
    encode(entry) !== bytes ||
    !sameKey(run.key, key) ||
    !run.pin.source ||
    run.pin.root !== key.root ||
    !sameScope(run.pin.scope, key.scope) ||
    !sameScope(run.pin.source.scope, key.scope) ||
    run.pin.source.provider !== key.provider ||
    run.pin.source.connectionId !== key.connectionId ||
    run.pin.source.repositoryId !== key.repositoryId ||
    (result && (result.head !== run.pin.revision || !sameKey(result.key, key)))
  )
    throw new Error("invalid managed test record");
  return entry;
}

function verifierFor(path: typeof ManagedReportPath.Type) {
  if (Schema.is(jsonPath)(path)) return "verifiedReport";
  if (Schema.is(xmlPath)(path)) return "verifiedJUnit";
  if (Schema.is(trxPath)(path)) return "verifiedTRX";
  return;
}

// A pre-intake summary has no report provenance. Never infer it from
// the fingerprint or substitute the requesting head for the origin.
function verifyOriginal(
  host: Host,
  setup: typeof ManagedTestSetup.Type,
  path: typeof ManagedReportPath.Type,
  {
    run,
    result,
    digest,
    junitDigest,
    junitPath,
    trxDigest,
    trxPath,
  }: typeof Stored.Type,
) {
  const { execution } = setup;
  if (!result || !execution) return;
  const exit = ManagedCommandExit.make({
    run,
    execution,
    termination: "exited",
    exitCode: result.result === "passed" ? 0 : 1,
    durationMs: result.durationMs,
  });
  if (digest && Schema.is(jsonPath)(path))
    return (
      host.verifiedReport?.(
        setup,
        ManagedPlaywrightEvidence.make({ exit, path, digest }),
      ) === true
    );
  if (junitDigest && junitPath === path)
    return (
      host.verifiedJUnit?.(
        setup,
        ManagedJUnitEvidence.make({
          exit,
          path: junitPath,
          digest: junitDigest,
        }),
      ) === true
    );
  if (trxDigest && trxPath === path)
    return (
      host.verifiedTRX?.(
        setup,
        ManagedTRXEvidence.make({ exit, path: trxPath, digest: trxDigest }),
      ) === true
    );
  return;
}

export const reserveManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
) {
  const planned = yield* prepareManagedTest(host);
  if (planned.status !== "needed") return planned;
  const { setup, report, ...target } = planned;
  if (report !== null) {
    const verifier = verifierFor(report);
    if (!verifier) return yield* invalid();
    if (typeof host[verifier] !== "function") return yield* denied();
  }
  const { key } = target;
  const state = yield* store(db, () => {
    let existing = read(db, key);
    if (!existing) {
      const run = ManagedRun.make({
        id: ManagedRun.fields.id.make(randomUUID()),
        key,
        pin: setup.registration.pin,
      });
      const bytes = encode({ run, result: null });
      const insert = db.prepare(
        "INSERT INTO main.managed_tests (fingerprint,entry) VALUES (?, ?) ON CONFLICT(fingerprint) DO NOTHING",
      );
      if (host.eligible(setup, { action: "reserve", run }) !== true)
        return null;
      if (insert.run(key.fingerprint, bytes).changes === 1)
        return { status: "reserved", run } as const;
      // A competing writer won between lookup and insertion. Recheck the
      // stored origin under the reader's grants.
      existing = read(db, key);
      if (!existing) throw new Error("unconfirmed reservation");
    }
    const check: Check = existing.result
      ? { action: "reuse", run: existing.run, result: existing.result }
      : { action: "wait", run: existing.run };
    if (host.eligible(setup, check) !== true) return null;
    // A denied caller must not trigger provenance checks or discover a
    // legacy row. Recheck authority after consulting the trusted verifier.
    if (existing.result && report !== null) {
      const verified = verifyOriginal(host, setup, report, existing);
      if (verified === undefined) return "unverified";
      if (!verified || host.eligible(setup, check) !== true) return null;
    } else if (digestCount(existing) > 0) return "unverified";
    return existing.result
      ? ({
          status: "reused",
          result: existing.result.result,
          origin: existing.result,
        } as const)
      : ({ status: "waiting" } as const);
  });
  if (!state) return yield* denied();
  if (state === "unverified") return yield* invalid();
  return { ...target, ...state };
});

export const finishManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
  report: unknown,
) {
  const decoded = yield* Schema.decodeUnknownEffect(Report)(
    report,
    strict,
  ).pipe(Effect.mapError(invalid));
  return yield* record(db, host, decoded);
});

export const finishManagedCommand = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: CommandHost,
  input: unknown,
) {
  const exit = yield* Schema.decodeUnknownEffect(ManagedCommandExit)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  return yield* finishExit(db, host, exit, null, (setup) =>
    host.verified(setup, exit),
  );
});

export const finishManagedPlaywright = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: PlaywrightHost,
  input: unknown,
) {
  const { exit, path, bytes } = yield* Schema.decodeUnknownEffect(
    PlaywrightInput,
  )(input, strict).pipe(Effect.mapError(invalid));
  const digest = yield* checkPlaywright(bytes, exit.exitCode, exit.durationMs);
  const evidence = ManagedPlaywrightEvidence.make({ exit, path, digest });
  return yield* finishExit(
    db,
    host,
    exit,
    { path, proof: { digest } },
    (setup) => host.verifiedReport(setup, evidence),
  );
});

export const finishManagedJUnit = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: JUnitHost,
  input: unknown,
) {
  const { exit, path, bytes } = yield* Schema.decodeUnknownEffect(JUnitInput)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  const digest = yield* checkJUnit(bytes, exit.exitCode, exit.durationMs);
  const evidence = ManagedJUnitEvidence.make({ exit, path, digest });
  return yield* finishExit(
    db,
    host,
    exit,
    { path, proof: { junitDigest: digest, junitPath: path } },
    (setup) => host.verifiedJUnit(setup, evidence),
  );
});

export const finishManagedTRX = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: TRXHost,
  input: unknown,
) {
  const { exit, path, bytes } = yield* Schema.decodeUnknownEffect(TRXInput)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  const digest = yield* checkTRX(bytes, exit.exitCode, exit.durationMs);
  const evidence = ManagedTRXEvidence.make({ exit, path, digest });
  return yield* finishExit(
    db,
    host,
    exit,
    { path, proof: { trxDigest: digest, trxPath: path } },
    (setup) => host.verifiedTRX(setup, evidence),
  );
});

function finishExit(
  db: DatabaseSync,
  host: Host,
  exit: CommandExit,
  report: Capture | null,
  verified: (setup: typeof ManagedTestSetup.Type) => boolean,
) {
  const { run, exitCode, durationMs } = exit;
  const result = ManagedTestResult.make({
    key: run.key,
    head: run.pin.revision,
    result: exitCode === 0 ? "passed" : "failed",
    durationMs,
  });
  return record(db, host, { run, result }, { exit, report, verified });
}

const record = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
  { run, result }: typeof Report.Type,
  command?: {
    readonly exit: CommandExit;
    readonly report: Capture | null;
    readonly verified: (setup: typeof ManagedTestSetup.Type) => boolean;
  },
) {
  const planned = yield* prepareManagedTest(host);
  if (
    planned.status !== "needed" ||
    planned.report !== (command?.report?.path ?? null) ||
    (command &&
      (!planned.setup.execution ||
        !sameExecution(planned.setup.execution, command.exit.execution))) ||
    !samePin(run.pin, planned.setup.registration.pin) ||
    !sameKey(run.key, planned.key) ||
    !sameKey(run.key, result.key) ||
    result.head !== planned.head
  )
    return yield* invalid();
  const outcome = yield* store(db, () => {
    const update = db.prepare(
      "UPDATE main.managed_tests SET entry = ? WHERE fingerprint = ? AND entry = ?",
    );
    const before = encode({ run, result: null });
    const after = encode({ run, result, ...command?.report?.proof });
    const check: Check = { action: "finish", run, result };
    if (host.eligible(planned.setup, check) !== true) return "denied";
    if (
      command &&
      (command.verified(planned.setup) !== true ||
        host.eligible(planned.setup, check) !== true)
    )
      return "denied";
    if (update.run(after, run.key.fingerprint, before).changes === 1)
      return "recorded";
    const saved = read(db, run.key);
    // read() requires canonical encoding. Compare the entire original
    // reservation, outcome and any report evidence on an ambiguous retry.
    return saved && encode(saved) === after ? "recorded" : "conflict";
  });
  if (outcome === "denied") return yield* denied();
  if (outcome === "conflict") return yield* invalid();
  return result;
});
