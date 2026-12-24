import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { coordinator } from "./client.ts";
import { Scope } from "./environment.ts";
import type { Input } from "./fixture.ts";
import { HistoryRow } from "./journal.ts";
import { readHistory, rebuild } from "./projection.ts";
import { withRuntime } from "./runtime.ts";
import { history } from "./static-fixture.ts";

const query = Effect.fnUntraced(function* (
  client: ReturnType<typeof coordinator>,
  _tag: "History" | "Rebuild",
) {
  const response = yield* client.post({ _tag });
  expect(response.status).toBe(200);
  const payload = yield* Effect.promise<unknown>(() => response.json());
  return yield* Schema.decodeUnknownEffect(Schema.Array(HistoryRow))(payload, {
    onExcessProperty: "error",
  });
});
const decodeRow = Schema.decodeEffect(HistoryRow);

test(
  "D1 history rebuilds atomically from accepted receipts for one scope at a time",
  () =>
    Effect.runPromise(
      withRuntime((host) =>
        Effect.gen(function* () {
          const { state, reserve } = yield* history("legacy");
          const scope = Scope.make(reserve.scope);
          const otherScope = Scope.make("example/second/staging");
          const staging = coordinator(host, scope);
          const other = coordinator(host, otherScope);
          const otherReserve = {
            ...reserve,
            scope: otherScope,
            actor: "user:other",
          };
          const cancel = {
            ...reserve,
            actor: "user:operator",
            action: { _tag: "Cancel" },
          } satisfies Input;
          const stale = {
            ...reserve,
            operation: "stale-promotion",
            generation: reserve.generation - 1,
          };
          yield* staging.seed(state);
          yield* other.seed(state);
          const reservation = {
            operation: reserve.operation,
            generation: reserve.generation,
            result: "reserved",
          } satisfies Pick<
            typeof HistoryRow.Encoded,
            "operation" | "generation" | "result"
          >;
          expect(yield* staging.decide(reserve)).toEqual(reservation);
          expect(yield* other.decide(otherReserve)).toEqual(reservation);
          const first = yield* decodeRow({
            ...reservation,
            position: 1,
            actor: reserve.actor,
            plan: reserve.plan,
          });
          const otherRow = yield* decodeRow({
            ...first,
            actor: otherReserve.actor,
          });
          expect(yield* query(staging, "Rebuild")).toEqual([first]);
          expect(yield* query(other, "Rebuild")).toEqual([otherRow]);

          const cancellation = {
            ...reservation,
            result: "cancelled",
          } satisfies Pick<
            typeof HistoryRow.Encoded,
            "operation" | "generation" | "result"
          >;
          expect(yield* staging.decide(cancel)).toEqual(cancellation);
          expect(yield* query(staging, "History")).toEqual([first]);
          const db = yield* host.database;
          yield* Effect.promise(() =>
            db
              .prepare(
                "UPDATE release_history SET position = 8, operation = ?, generation = ? WHERE scope = ?",
              )
              .bind(stale.operation, stale.generation, scope)
              .run(),
          );
          expect(yield* query(staging, "History")).toEqual([
            yield* decodeRow({
              ...first,
              position: 8,
              operation: stale.operation,
              generation: stale.generation,
            }),
          ]);
          expect(yield* staging.decide(stale)).toEqual({ reason: "stale" });
          expect(yield* staging.decide(reserve)).toEqual(reservation);
          expect(yield* staging.decide(cancel)).toEqual(cancellation);

          yield* host.restart;
          const restartedDb = yield* host.database;
          const expected = [
            first,
            yield* decodeRow({
              ...first,
              ...cancellation,
              position: 2,
              actor: cancel.actor,
            }),
          ];
          const rows = yield* query(staging, "Rebuild");
          expect(rows).toEqual(expected);
          expect(yield* query(staging, "Rebuild")).toEqual(expected);
          expect(yield* query(other, "History")).toEqual([otherRow]);
          expect(yield* rebuild(restartedDb, scope, rows.toReversed())).toEqual(
            expected,
          );
          expect(
            yield* Effect.flip(rebuild(restartedDb, scope, [...rows, ...rows])),
          ).toMatchObject({
            _tag: "ProjectionError",
            operation: "rebuild",
          });
          expect(yield* query(staging, "History")).toEqual(expected);

          yield* Effect.promise(() =>
            restartedDb.exec("DROP TABLE release_history"),
          );
          expect(
            yield* Effect.flip(readHistory(restartedDb, scope)),
          ).toMatchObject({
            _tag: "ProjectionError",
            operation: "read",
          });
          expect(yield* query(staging, "Rebuild")).toEqual(expected);
          expect(yield* query(other, "History")).toEqual([]);
          expect(yield* query(other, "Rebuild")).toEqual([otherRow]);
          expect(yield* query(staging, "History")).toEqual(expected);
        }),
      ),
    ),
  30_000,
);
