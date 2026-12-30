import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Scheduler, Schema } from "effect";

import {
  CandidatePin,
  ManagedReportPath,
  PlanError,
} from "../preview-plan/index.ts";
import { prepareIntegration } from "./managed-integration.ts";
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
  prepareManagedPlan,
  prepareManagedTest,
} from "./managed-results.ts";
import {
  ManagedRun,
  ManagedRetry,
  ManagedTestHistory,
} from "./managed-run-contract.ts";
import { managedStore as store } from "./managed-store.ts";
import { checkTRX, TRXReportDigest } from "./managed-trx.ts";

export { ManagedRun, ManagedRetry, ManagedTestHistory };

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
type VerifyEvidence<Evidence> = (
  setup: typeof ManagedTestSetup.Type,
  evidence: Evidence,
) => boolean;
type Host = Pick<typeof ManagedTestHost.Service, "current" | "read"> & {
  readonly verifiedReport?: VerifyEvidence<
    typeof ManagedPlaywrightEvidence.Type
  >;
  readonly verifiedJUnit?: VerifyEvidence<typeof ManagedJUnitEvidence.Type>;
  readonly verifiedTRX?: VerifyEvidence<typeof ManagedTRXEvidence.Type>;
  // Historical proof includes the operator request and independently
  // confirmed terminal timeout with the original worker fenced off.
  readonly verifiedTimeout?: VerifyEvidence<typeof ManagedRetry.Type>;
  // A trusted synchronous gate under the host's policy and registration
  // fence. Verify the origin even when the requesting pin has changed.
  readonly eligible: (
    setup: typeof ManagedTestSetup.Type,
    check: Check,
  ) => boolean;
};

type RetryHost = Host &
  Required<Pick<Host, "verifiedTimeout">> & {
    readonly authorizedRetry: VerifyEvidence<typeof ManagedRetry.Type>;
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
const sameRun = Schema.toEquivalence(ManagedRun);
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
  retry: Schema.optionalKey(ManagedRetry),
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
    Schema.makeFilter(
      ({ run, retry }) =>
        !retry ||
        (retry.run.id !== run.id &&
          sameKey(retry.run.key, run.key) &&
          samePin(retry.run.pin, run.pin)),
    ),
  ),
);
const encode = (entry: typeof Stored.Type) =>
  Option.getOrThrow(Schema.encodeOption(Stored)(entry));
const decode = Schema.decodeUnknownOption(Stored, strict);
const sameScope = Schema.toEquivalence(CandidatePin.fields.scope);
const invalid = () => PlanError.make({ phase: "evidence" });
const denied = () => PlanError.make({ phase: "grant" });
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

function matches(entry: typeof Stored.Type | undefined, bytes: string) {
  return entry !== undefined && encode(entry) === bytes;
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

const requireVerifier = Effect.fnUntraced(function* (
  host: Host,
  report: typeof ManagedReportPath.Type | null,
) {
  if (report === null) return;
  const verifier = verifierFor(report);
  if (!verifier) return yield* invalid();
  if (typeof host[verifier] !== "function") return yield* denied();
});
const prepareReservation = Effect.fnUntraced(function* (host: Host) {
  const planned = yield* prepareManagedTest(host);
  if (planned.status === "needed") yield* requireVerifier(host, planned.report);
  return planned;
});

function verifyRetryHistory(
  host: Host,
  setup: typeof ManagedTestSetup.Type,
  retry: typeof ManagedRetry.Type | undefined,
) {
  if (!retry) return true;
  return (
    setup.execution &&
    sameExecution(setup.execution, retry.execution) &&
    host.verifiedTimeout?.(setup, retry) === true
  );
}

const newRun = (key: Run["key"], pin: Run["pin"]) =>
  ManagedRun.make({ id: ManagedRun.fields.id.make(randomUUID()), key, pin });

const prepareReplacement = (db: DatabaseSync) =>
  db.prepare(
    "UPDATE main.managed_tests SET entry = ? WHERE fingerprint = ? AND entry = ?",
  );

export const retryManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: RetryHost,
  input: unknown,
) {
  const retry = yield* Schema.decodeUnknownEffect(ManagedRetry)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  const planned = yield* prepareReservation(host);
  if (
    planned.status !== "needed" ||
    !sameKey(retry.run.key, planned.key) ||
    !samePin(retry.run.pin, planned.setup.registration.pin)
  )
    return yield* invalid();
  const { setup, report: _report, ...target } = planned;
  const decision = yield* store(db, () => {
    const run = newRun(target.key, setup.registration.pin);
    const allowed = () =>
      host.authorizedRetry(setup, retry) === true &&
      host.eligible(setup, { action: "reserve", run }) === true;
    if (!allowed()) return "denied";
    // Only the exact first, pending reservation can be exchanged. A
    // completion or another retry changes the row and wins the race.
    const before = encode({ run: retry.run, result: null });
    const pending = read(db, target.key);
    if (!matches(pending, before) || run.id === retry.run.id) return "conflict";
    const after = encode({ run, result: null, retry });
    const update = prepareReplacement(db);
    if (!verifyRetryHistory(host, setup, retry) || !allowed()) return "denied";
    return update.run(after, target.key.fingerprint, before).changes === 1
      ? run
      : "conflict";
  });
  if (decision === "denied") return yield* denied();
  if (decision === "conflict") return yield* invalid();
  return { ...target, status: "reserved", run: decision } as const;
});

function permission(existing: typeof Stored.Type): Check {
  return existing.result
    ? { action: "reuse", run: existing.run, result: existing.result }
    : { action: "wait", run: existing.run };
}

function reportProof(
  host: Host,
  setup: typeof ManagedTestSetup.Type,
  report: typeof ManagedReportPath.Type | null,
  existing: typeof Stored.Type,
) {
  if (existing.result && report !== null)
    return verifyOriginal(host, setup, report, existing);
  return digestCount(existing) > 0 ? undefined : true;
}

function inspectReservation(
  host: Host,
  setup: typeof ManagedTestSetup.Type,
  report: typeof ManagedReportPath.Type | null,
  existing: typeof Stored.Type,
  eligible: Host["eligible"],
) {
  const check = permission(existing);
  if (eligible(setup, check) !== true) return null;
  // A denied caller must not trigger provenance checks or discover a
  // legacy row. Recheck authority after consulting the trusted verifier.
  if (
    existing.retry &&
    (!verifyRetryHistory(host, setup, existing.retry) ||
      eligible(setup, check) !== true)
  )
    return null;
  const verified = reportProof(host, setup, report, existing);
  if (existing.result && report !== null && eligible(setup, check) !== true)
    return null;
  if (verified === undefined) return "unverified";
  if (!verified) return null;
  return existing.result
    ? ({
        status: "reused",
        result: existing.result.result,
        origin: existing.result,
      } as const)
    : ({ status: "waiting" } as const);
}

type Needed = Extract<
  Effect.Success<ReturnType<typeof prepareManagedTest>>,
  { status: "needed" }
>;
const reserve = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
  planned: Needed,
  eligible: Host["eligible"],
  access: "reuse" | "reserve",
) {
  const { setup, report, ...target } = planned;
  const { key } = target;
  const decision = yield* store(db, () => {
    let existing = read(db, key);
    if (access === "reuse" && !existing?.result) return null;
    if (!existing) {
      const run = newRun(key, setup.registration.pin);
      const bytes = encode({ run, result: null });
      const insert = db.prepare(
        "INSERT INTO main.managed_tests (fingerprint,entry) VALUES (?, ?) ON CONFLICT(fingerprint) DO NOTHING",
      );
      if (eligible(setup, { action: "reserve", run }) !== true) return null;
      if (insert.run(key.fingerprint, bytes).changes === 1)
        return {
          state: { status: "reserved", run },
          original: bytes,
        } as const;
      // A competing writer won between lookup and insertion. Recheck the
      // stored origin under the reader's grants.
      existing = read(db, key);
      if (!existing) throw new Error("unconfirmed reservation");
    }
    const original = encode(existing);
    const state = inspectReservation(host, setup, report, existing, eligible);
    return { state, original } as const;
  });
  if (!decision?.state) return yield* denied();
  if (decision.state === "unverified") return yield* invalid();
  return {
    attempt: { ...target, ...decision.state },
    original: decision.original,
  };
});

export const reserveManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
) {
  const planned = yield* prepareReservation(host);
  if (planned.status !== "needed") return planned;
  const { attempt } = yield* reserve(
    db,
    host,
    planned,
    (setup, entry) => host.eligible(setup, entry),
    "reserve",
  );
  return attempt;
});

// The operator owns the approved pair for this entire decision. Never
// accept a caller-supplied plan or run a second, independent source scan.
export const reserveIntegratedTest = Effect.fn("managed.reserveIntegrated")(
  function* (
    db: DatabaseSync,
    host: Parameters<typeof prepareIntegration>[0] &
      Omit<Host, "current" | "read">,
  ) {
    const { check, allowed, previewStatus, integrated, plan } =
      yield* prepareIntegration(host);
    yield* check;
    if (plan.status === "held" || integrated.status !== "needed")
      return { plan, attempt: null };
    if (previewStatus === "review") {
      const { advisory, installationId, serviceId, preview, integrated } = plan;
      return {
        plan: {
          advisory,
          installationId,
          serviceId,
          preview,
          integrated,
          status: "held",
          reason: "preview-review",
        },
        attempt: null,
      } as const;
    }
    let selected: Check | undefined;
    const permitted: Host["eligible"] = (setup, entry) =>
      sameKey(plan.next, entry.run.key) &&
      allowed() &&
      host.eligible(setup, entry) === true &&
      allowed();
    const eligible: Host["eligible"] = (setup, entry) => {
      // A losing insert can change the action and origin. Retain the
      // exact final check for the reply, including a committed insertion.
      selected = entry;
      return permitted(setup, entry);
    };
    yield* requireVerifier(host, integrated.report);
    const attempt = yield* Effect.result(
      reserve(
        db,
        host,
        integrated,
        eligible,
        plan.status === "replan" ? "reserve" : "reuse",
      ),
    );
    const deliver = yield* Effect.try({
      try: () => {
        if (attempt._tag === "Failure")
          return selected ? permitted(integrated.setup, selected) : allowed();
        // Reconfirm the exact winning row, including any previous timeout,
        // under its own action grant at handoff.
        const { original } = attempt.success;
        const { setup, report, key } = integrated;
        const row = read(db, key);
        if (!row || encode(row) !== original) return false;
        if (attempt.success.attempt.status === "reserved")
          return permitted(setup, { action: "reserve", run: row.run });
        const checked = inspectReservation(host, setup, report, row, permitted);
        return (
          !!checked &&
          checked !== "unverified" &&
          matches(read(db, key), original) &&
          permitted(setup, permission(row))
        );
      },
      catch: denied,
    });
    if (!deliver) return yield* denied();
    if (attempt._tag === "Failure") return yield* attempt.failure;
    return { plan, attempt: attempt.success.attempt };
  },
);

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
    const check: Check = { action: "finish", run, result };
    if (host.eligible(planned.setup, check) !== true) return "denied";
    if (
      command &&
      (command.verified(planned.setup) !== true ||
        host.eligible(planned.setup, check) !== true)
    )
      return "denied";
    const entry = read(db, run.key);
    if (!entry || !sameRun(entry.run, run)) return "conflict";
    const audit = entry.retry ? { retry: entry.retry } : {};
    const before = encode({ run, result: null, ...audit });
    const after = encode({ run, result, ...audit, ...command?.report?.proof });
    const update = prepareReplacement(db);
    if (!verifyRetryHistory(host, planned.setup, entry.retry)) return "denied";
    if (entry.retry && host.eligible(planned.setup, check) !== true)
      return "denied";
    if (update.run(after, run.key.fingerprint, before).changes === 1)
      return "recorded";
    const saved = read(db, run.key);
    // read() requires canonical encoding. Compare the entire original
    // reservation, outcome and any report evidence on an ambiguous retry.
    return matches(saved, after) ? "recorded" : "conflict";
  });
  if (outcome === "denied") return yield* denied();
  if (outcome === "conflict") return yield* invalid();
  return result;
});

type HistoryHost = Host & {
  readonly canDiscloseAttempt?: Host["eligible"];
  readonly canDiscloseTimeout?: Host["verifiedTimeout"];
  // Check access to this candidate and registration throughout the read.
  readonly authorizedHistory: (
    setup: typeof ManagedTestSetup.Type,
    key: Run["key"] | null,
  ) => boolean;
  // Independently confirm both attempts and the recorded outcome.
  readonly confirmedHistory: (
    setup: typeof ManagedTestSetup.Type,
    key: Run["key"],
    history: {
      readonly run: Run | null;
      readonly previous: Run | null;
      readonly result: Result | null;
    },
  ) => boolean;
};

function projectAttempt(
  pin: Run["pin"],
  required: boolean,
  row: typeof Stored.Type,
): typeof ManagedTestHistory.Type.test {
  const { run, retry, result } = row;
  const origin = {
    runId: run.id,
    originHead: run.pin.revision,
    required,
    match: samePin(pin, run.pin) ? "same-candidate" : "matching-inputs",
    ...(retry && {
      previous: {
        runId: retry.run.id,
        durationMs: retry.durationMs,
        reason: retry.reason,
      },
    }),
  } as const;
  return result
    ? { ...origin, status: result.result, durationMs: result.durationMs }
    : { ...origin, status: "waiting", reason: "awaiting-verified-result" };
}

export const readManagedTestHistory = Effect.fn("managed.history")(function* (
  db: DatabaseSync,
  host: HistoryHost,
) {
  const planned = yield* prepareManagedPlan(host);
  const { setup, head } = planned;
  const {
    installationId,
    serviceId,
    registration: { pin },
  } = setup;
  const { scope, changeId, version, candidateId, generation } = pin;
  const history = (test: typeof ManagedTestHistory.Type.test) =>
    ManagedTestHistory.make({
      advisory: true,
      installationId,
      serviceId,
      scope,
      changeId,
      version,
      candidateId,
      generation,
      head,
      test,
    });
  const granted = yield* Effect.try({
    try: () =>
      host.authorizedHistory(
        setup,
        planned.status === "needed" ? planned.key : null,
      ) === true,
    catch: () => PlanError.make({ phase: "store" }),
  });
  if (!granted) return yield* denied();
  if (planned.status === "review")
    return history({
      status: "held",
      reason: "review",
      reasons: planned.reasons,
    });
  if (planned.status === "skipped")
    return history({
      status: "skipped",
      required: false,
      reason: planned.reason,
    });

  const { key, report, required } = planned;
  yield* requireVerifier(host, report);
  const confirm = (row: typeof Stored.Type | undefined) =>
    host.confirmedHistory(setup, key, {
      run: row?.run ?? null,
      previous: row?.retry?.run ?? null,
      result: row?.result ?? null,
    }) === true;
  let attempt: Check | undefined;
  let timeout: typeof ManagedRetry.Type | undefined;
  // Grant callbacks only. The operator holds one policy snapshot through
  // each synchronous sample, including the final key and session checks.
  const origin = () => {
    if (host.authorizedHistory(setup, key) !== true) return false;
    if (!attempt) return true;
    if (
      timeout &&
      host.canDiscloseTimeout &&
      host.canDiscloseTimeout(setup, timeout) !== true
    )
      return false;
    if (
      host.canDiscloseAttempt &&
      host.canDiscloseAttempt(setup, attempt) !== true
    )
      return false;
    return host.authorizedHistory(setup, key) === true;
  };
  const sample = <A>(query: () => A) =>
    Effect.interruptible(
      Effect.try({
        try: query,
        catch: () => PlanError.make({ phase: "store" }),
      }),
    );
  // Each private callback gets its own interruption boundary. Keep both
  // queries and the proof between them in the same scheduler turn.
  const allowed = Effect.gen(function* () {
    if (!(yield* sample(origin))) return false;
    const entry = attempt;
    if (!entry) return true;
    if (!(yield* sample(() => host.eligible(setup, entry) === true)))
      return false;
    return yield* sample(origin);
  });
  const lookup = Effect.gen(function* () {
    yield* store(db, () => undefined);
    if (!(yield* allowed)) return yield* denied();
    return yield* sample(() => read(db, key));
  });
  const snapshot = (entry: typeof Stored.Type | undefined) =>
    entry && encode(entry);
  const checkRetry = Effect.fnUntraced(function* (
    retry: typeof ManagedRetry.Type,
  ) {
    timeout = retry;
    if (!(yield* allowed)) return false;
    if (!(yield* sample(() => verifyRetryHistory(host, setup, retry))))
      return false;
    return yield* allowed;
  });
  const result = yield* Effect.gen(function* () {
    const row = yield* lookup;
    const bytes = snapshot(row);
    let verified: boolean | undefined = true;
    if (row) {
      attempt = permission(row);
      if (!(yield* allowed)) return null;
      if (row.retry && !(yield* checkRetry(row.retry))) return null;
      verified = yield* sample(() => reportProof(host, setup, report, row));
      if (verified === false || !(yield* allowed)) return null;
    }
    // Even a missing or unverified row requires independent confirmation.
    if (!(yield* sample(origin)) || !(yield* sample(() => confirm(row))))
      return null;
    const latest = yield* lookup;
    if (!(yield* allowed)) return null;
    if (snapshot(row) !== bytes || snapshot(latest) !== bytes) return "changed";
    if (verified === undefined) return "unverified";
    return history(
      latest
        ? projectAttempt(pin, required, latest)
        : { status: "held", reason: "unreserved", required },
    );
  }).pipe(
    Effect.catch((failure) =>
      allowed.pipe(
        Effect.mapError(denied),
        Effect.flatMap((ok) => Effect.fail(ok ? failure : denied())),
      ),
    ),
    Effect.provideService(Scheduler.PreventSchedulerYield, true),
  );
  if (!result) return yield* denied();
  if (result === "unverified") return yield* invalid();
  if (result === "changed") return yield* PlanError.make({ phase: "changed" });
  return result;
});
