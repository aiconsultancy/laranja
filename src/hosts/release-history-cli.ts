import { Console, DateTime, Effect, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { fetchHistory } from "./cloud.ts";
import {
  HistoryQuery,
  isGeneration,
  ReleaseHistory,
} from "./release-history.ts";

function renderHistory(history: typeof ReleaseHistory.Type) {
  const rows = history.releases.map((r) =>
    [
      String(r.generation) +
        (r.generation === history.generation ? " · live" : ""),
      r.switched?.action === "rollback"
        ? "rollback to " + String(r.switched.restored)
        : (r.switched?.action ?? "unrecorded"),
      r.switched?.by ?? "unknown",
      r.switchedAt === null
        ? "unknown time"
        : DateTime.formatIso(DateTime.makeUnsafe(r.switchedAt)),
      r.change
        ? `${r.change.changeId} ${r.change.head.slice(0, 12)} verified by ${r.change.verifier}`
        : r.evidence
          ? "evidence unavailable"
          : "no evidence",
      r.artifactDigest.slice(0, 12),
      ...(r.rollback
        ? [
            `restore: laranja rollback --generation ${r.rollback.generation} --to ${r.rollback.to}`,
          ]
        : []),
    ].join("  "),
  );
  if (!rows.length) rows.push("No releases recorded in this range.");
  if (history.next !== null)
    rows.push("Older releases: laranja history --before " + history.next);
  return rows.join("\n");
}
export const historyCommand = Effect.fn("cli.history")(function* (
  args: readonly string[],
) {
  const json = args.at(-1) === "--json";
  const [flag, before, ...extra] = args.slice(1, json ? -1 : undefined);
  if (
    extra.length ||
    (flag !== undefined && (flag !== "--before" || !isGeneration(before)))
  )
    return yield* PlanError.make({ phase: "arguments" });
  const query = yield* Schema.decodeEffect(HistoryQuery)(
    flag === undefined ? {} : { before: Number(before) },
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
  const history = yield* fetchHistory(query);
  if (!json) return yield* Console.log(renderHistory(history));
  const output = yield* Schema.encodeEffect(
    Schema.fromJsonString(ReleaseHistory),
  )(history).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(output);
});
