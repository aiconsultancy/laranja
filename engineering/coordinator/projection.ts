import type { D1Database } from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import type { Scope } from "./environment.ts";
import { HistoryRow, projectionLimit } from "./journal.ts";

class ProjectionError extends Schema.TaggedError<ProjectionError>()(
  "ProjectionError",
  {
    operation: Schema.Literals(["rebuild", "read"]),
    cause: Schema.Defect(),
  },
) {}

const StoredRows = Schema.Array(
  Schema.Struct({
    ...HistoryRow.fields,
    plan: Schema.fromJsonString(HistoryRow.fields.plan),
  }),
).check(Schema.isMaxLength(projectionLimit));
const decodeRows = Schema.decodeUnknownEffect(StoredRows, {
  onExcessProperty: "error",
});
const create = `CREATE TABLE IF NOT EXISTS release_history (
  scope TEXT NOT NULL,
  position INTEGER NOT NULL,
  operation TEXT NOT NULL,
  generation INTEGER NOT NULL,
  result TEXT NOT NULL,
  actor TEXT NOT NULL,
  delegator TEXT,
  plan TEXT NOT NULL,
  PRIMARY KEY (scope, position)
) STRICT`;
const remove = "DELETE FROM release_history WHERE scope = ?";
const insert = `INSERT INTO release_history
  (scope, position, operation, generation, result, actor, delegator, plan)
  VALUES (?, ?, ?, ?, ?, ?, ?, ?)`;
const select = `SELECT position, operation, generation, result, actor, delegator, plan
  FROM release_history WHERE scope = ? ORDER BY position LIMIT ${projectionLimit + 1}`;

export const rebuild = Effect.fn("projection.rebuild")(function* (
  db: D1Database,
  scope: typeof Scope.Type,
  rows: readonly (typeof HistoryRow.Type)[],
) {
  const stored = yield* Schema.encodeEffect(StoredRows)(rows);
  // D1 runs the whole batch as a transaction, including recreation after loss.
  const results = yield* Effect.tryPromise({
    try: () => {
      const statement = db.prepare(insert);
      return db.batch([
        db.prepare(create),
        db.prepare(remove).bind(scope),
        ...stored.map((row) =>
          statement.bind(
            scope,
            row.position,
            row.operation,
            row.generation,
            row.result,
            row.actor,
            row.delegator,
            row.plan,
          ),
        ),
        db.prepare(select).bind(scope),
      ]);
    },
    catch: (cause) => ProjectionError.make({ operation: "rebuild", cause }),
  });
  return yield* decodeRows(results.at(-1)?.results);
});

export const readHistory = Effect.fn("projection.readHistory")(function* (
  db: D1Database,
  scope: typeof Scope.Type,
) {
  const result = yield* Effect.tryPromise({
    try: () => db.prepare(select).bind(scope).all<unknown>(),
    catch: (cause) => ProjectionError.make({ operation: "read", cause }),
  });
  return yield* decodeRows(result.results);
});
