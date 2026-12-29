import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import { CandidatePin, PlanError } from "../preview-plan/index.ts";
import {
  type ManagedTestHost,
  ManagedTestResult,
  type ManagedTestSetup,
  prepareManagedTest,
} from "./managed-results.ts";

export const ManagedRun = Schema.Struct({
  id: Schema.String.check(Schema.isUUID(4)).pipe(Schema.brand("ManagedRunId")),
  key: ManagedTestResult.fields.key,
  pin: CandidatePin,
});
const Report = Schema.Struct({
  run: ManagedRun,
  result: ManagedTestResult,
});
type Run = typeof ManagedRun.Type;
type Result = typeof ManagedTestResult.Type;
type Host = Pick<typeof ManagedTestHost.Service, "current" | "read"> & {
  // A trusted synchronous gate under the host's policy and registration
  // fence. Verify the origin even when the requesting pin has changed.
  readonly eligible: (
    setup: typeof ManagedTestSetup.Type,
    run: Run,
    result: Result | null,
  ) => boolean;
};

const strict = { onExcessProperty: "error" } as const;
const sameKey = Schema.toEquivalence(ManagedRun.fields.key);
const samePin = Schema.toEquivalence(CandidatePin);
const sameResult = Schema.toEquivalence(ManagedTestResult);
const Stored = Schema.fromJsonString(
  Schema.Struct({
    run: ManagedRun,
    result: Schema.NullOr(ManagedTestResult),
  }),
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
      if (db.isTransaction)
        throw new Error("dedicated autocommit connection required");
      return action();
    },
    catch: () => PlanError.make({ phase: "store" }),
  });

// Provision once on a new, empty operator-owned database. Reopening never
// creates or clears a table. Losing it requires manual reconciliation.
export const initializeManagedRuns = (db: DatabaseSync) =>
  store(db, () =>
    db.exec(
      "CREATE TABLE managed_tests (fingerprint TEXT PRIMARY KEY, entry TEXT NOT NULL) STRICT",
    ),
  );

function read(db: DatabaseSync, key: Run["key"]) {
  const row = db
    .prepare("SELECT entry FROM managed_tests WHERE fingerprint = ?")
    .get(key.fingerprint);
  const bytes = row?.["entry"];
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

export const reserveManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
) {
  const planned = yield* prepareManagedTest(host);
  if (planned.status !== "needed") return planned;
  const { setup, ...target } = planned;
  const { key } = target;
  const state = yield* store(db, () => {
    const run = ManagedRun.make({
      id: ManagedRun.fields.id.make(randomUUID()),
      key,
      pin: setup.registration.pin,
    });
    const bytes = encode({ run, result: null });
    const insert = db.prepare(
      "INSERT INTO managed_tests VALUES (?, ?) ON CONFLICT(fingerprint) DO NOTHING",
    );
    if (host.eligible(setup, run, null) !== true) return null;
    const { changes } = insert.run(key.fingerprint, bytes);
    if (changes === 1) return { status: "reserved", run } as const;
    const existing = read(db, key);
    if (host.eligible(setup, existing.run, existing.result) !== true)
      return null;
    return existing.result
      ? ({
          status: "reused",
          result: existing.result.result,
          origin: existing.result,
        } as const)
      : ({ status: "waiting" } as const);
  });
  if (!state) return yield* denied();
  return { ...target, ...state };
});

export const finishManagedTest = Effect.fnUntraced(function* (
  db: DatabaseSync,
  host: Host,
  report: unknown,
) {
  const { run, result } = yield* Schema.decodeUnknownEffect(Report)(
    report,
    strict,
  ).pipe(Effect.mapError(invalid));
  const planned = yield* prepareManagedTest(host);
  if (
    planned.status !== "needed" ||
    !samePin(run.pin, planned.setup.registration.pin) ||
    !sameKey(run.key, planned.key) ||
    !sameKey(run.key, result.key) ||
    result.head !== planned.head
  )
    return yield* invalid();
  const outcome = yield* store(db, () => {
    const update = db.prepare(
      "UPDATE managed_tests SET entry = ? WHERE fingerprint = ? AND entry = ?",
    );
    const before = encode({ run, result: null });
    const after = encode({ run, result });
    if (host.eligible(planned.setup, run, result) !== true) return "denied";
    if (update.run(after, run.key.fingerprint, before).changes === 1)
      return "recorded";
    const saved = read(db, run.key);
    return Schema.toEquivalence(ManagedRun)(saved.run, run) &&
      saved.result &&
      sameResult(saved.result, result)
      ? "recorded"
      : "conflict";
  });
  if (outcome === "denied") return yield* denied();
  if (outcome === "conflict") return yield* invalid();
  return result;
});
