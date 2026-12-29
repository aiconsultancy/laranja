import type { DatabaseSync } from "node:sqlite";

import { Effect, Option, Schema } from "effect";

import { GithubWorkspace } from "../src/hosts/github-change.ts";
import { ManagedTestSetup } from "../src/hosts/managed-results.ts";
import { ManagedRun } from "../src/hosts/managed-runs.ts";
import { PlanError } from "../src/preview-plan/index.ts";

// One serial operator, one pre-approved job. Reuse the dedicated, durable
// database and connection settings from the managed run rehearsal.
export const StartEpoch = Schema.Natural.check(
  Schema.isLessThanOrEqualTo(Number.MAX_SAFE_INTEGER),
).pipe(Schema.brand("ManagedStartEpoch"));

const StartRecord = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    epoch: StartEpoch,
    approved: ManagedTestSetup,
    workspace: GithubWorkspace,
    closed: Schema.Boolean,
    pending: Schema.NullOr(ManagedRun),
  }),
);
type StartRecord = typeof StartRecord.Type;
const encode = (entry: StartRecord) =>
  Option.getOrThrow(Schema.encodeOption(StartRecord)(entry));
const decode = Schema.decodeUnknownOption(StartRecord, {
  onExcessProperty: "error",
});
const store = <A>(db: DatabaseSync, run: () => A) =>
  Effect.try({
    try: () => {
      if (db.isTransaction !== false) throw new Error("expected autocommit");
      return run();
    },
    catch: () => PlanError.make({ phase: "store" }),
  });
const raw = (db: DatabaseSync) =>
  db.prepare("SELECT snapshot FROM main.managed_start WHERE id = 1").get()?.[
    "snapshot"
  ];

export const provisionStart = (
  db: DatabaseSync,
  initial: Pick<StartRecord, "approved" | "workspace" | "epoch">,
) =>
  store(db, () => {
    db.exec(
      "CREATE TABLE main.managed_start (id INTEGER PRIMARY KEY CHECK(id=1), snapshot TEXT NOT NULL) STRICT",
    );
    const bytes = encode({
      ...initial,
      version: 1,
      closed: false,
      pending: null,
    });
    const result = db
      .prepare("INSERT INTO main.managed_start VALUES (1, ?)")
      .run(bytes);
    if (result.changes !== 1 || raw(db) !== bytes)
      throw new Error("missing custody");
  });

export const inspectStart = (db: DatabaseSync) =>
  store(db, () => {
    const bytes = raw(db);
    const entry = Option.getOrThrow(decode(bytes));
    if (encode(entry) !== bytes) throw new Error("invalid custody");
    return entry;
  });

export const beginStart = Effect.fnUntraced(function* (db: DatabaseSync) {
  const prior = yield* inspectStart(db);
  if (prior.closed) return yield* PlanError.make({ phase: "changed" });
  let expected = encode(prior);
  const save = (next: StartRecord) =>
    store(db, () => {
      const bytes = encode(next);
      db.exec("BEGIN IMMEDIATE");
      try {
        const result = db
          .prepare(
            "UPDATE main.managed_start SET snapshot = ? WHERE id = 1 AND snapshot = ?",
          )
          .run(bytes, expected);
        if (result.changes !== 1 || raw(db) !== bytes)
          throw new Error("unconfirmed custody");
        db.exec("COMMIT");
      } finally {
        if (db.isTransaction) db.exec("ROLLBACK");
      }
      expected = bytes;
    });
  // Only this attempt can advance from its own stop. Reopening never clears it.
  yield* save({ ...prior, closed: true });
  return {
    prior,
    ignore: save(prior),
    observe: (workspace: StartRecord["workspace"]) =>
      save({
        ...prior,
        closed: true,
        workspace: {
          ...workspace,
          history: prior.workspace.history,
          lastDelivery: null,
        },
      }),
    confirm: (
      workspace: StartRecord["workspace"],
      pending: typeof ManagedRun.Type,
      loseReply: boolean,
    ) =>
      save({
        ...prior,
        pending,
        workspace: loseReply
          ? { ...workspace, history: prior.workspace.history }
          : workspace,
      }),
  };
});
