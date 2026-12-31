import type { DurableObjectState } from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { current, deny, type Session } from "./authority.ts";
import { Environment } from "./environment.ts";
import { HistoryRow, records, started } from "./journal.ts";
import { directOperator } from "./permissions.ts";
import { readHistory, rebuild } from "./projection.ts";
import type { TrustedBindings } from "./writer.ts";

const sameRows = Schema.toEquivalence(Schema.Array(HistoryRow));
const samePlan = Schema.toEquivalence(HistoryRow.fields.plan);

export const history = Effect.fn("history")(function* (
  ctx: DurableObjectState,
  bindings: TrustedBindings,
  session: Session,
  action: "History" | "Rebuild",
) {
  const { target } = session.intent;
  const { scope } = target;
  if (
    scope !== ctx.id.name ||
    session.intent.action !== "Cancel" ||
    !directOperator(session.rules, session.principal, target) ||
    session.authority.delegation !== undefined
  )
    return deny();
  yield* current(bindings.CONTROL, session);

  const { kv } = ctx.storage;
  const state = kv.get("state");
  if (state === undefined) return deny(409);
  if (
    !Schema.is(Environment.definition.state)(state) ||
    state.staticScope !== scope
  )
    return deny(500);
  if (state.generation !== target.generation || !started(kv, target))
    return deny(409);

  const expected = records(kv, scope);
  if (expected === "oversized") return deny(413);
  if (
    !expected?.some(
      (row) =>
        row.operation === target.operation &&
        row.generation === target.generation &&
        row.result === "executing" &&
        samePlan(row.plan, target.plan),
    )
  )
    return deny(500);

  // The index is usable only when its ordered rows agree with the journal.
  const projected = yield* action === "Rebuild"
    ? rebuild(bindings.INDEX, scope, expected)
    : readHistory(bindings.INDEX, scope).pipe(Effect.mapError(() => deny(409)));
  if (!sameRows(projected, expected))
    return deny(action === "Rebuild" ? 503 : 409);
  yield* current(bindings.CONTROL, session);
  return Response.json(projected, { headers: { "Cache-Control": "no-store" } });
});
