import { Effect, Schema } from "effect";

import type { verifier } from "./access.ts";
import { EnvironmentInput, EnvironmentView } from "./environment-contract.ts";
import { hash } from "./import-site.ts";

const operation = EnvironmentInput.fields.operation;
const history = EnvironmentView.fields.history;
const Cursor = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("EnvironmentEventCursor"),
);
export const PhaseQuery = Schema.Struct({
  operation,
  after: Schema.optionalKey(Cursor),
});
export const PhasePage = Schema.Struct({
  operation,
  mode: Schema.Literals(["snapshot", "resumed"]),
  cursor: Cursor,
  events: history,
  snapshot: EnvironmentView,
}).check(
  Schema.makeFilter(({ operation, mode, events }) =>
    mode === "snapshot"
      ? events.length === 0
      : events.every((row) => row.operation === operation),
  ),
);

type Reader = Pick<
  Effect.Success<ReturnType<ReturnType<typeof verifier>>>,
  "principal" | "issuer" | "audience" | "requestOrigin"
>;

// The trusted coordinator supplies a contiguous newest-first journal tail.
// Anchor on the global head so even an idle subscription can advance past
// unrelated releases. An empty history has no evidence of continuity.
export const phasePage = Effect.fn("environment.events")(function* (
  { principal, issuer, audience, requestOrigin }: Reader,
  view: typeof EnvironmentView.Type,
  { operation, after }: typeof PhaseQuery.Type,
) {
  const point = Effect.fnUntraced(function* (
    row: (typeof history.Type)[number] | null,
  ) {
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )([
      "environment/events/v1",
      issuer,
      audience,
      requestOrigin,
      principal,
      view.scope,
      operation,
      row && [
        row.operation,
        row.generation,
        row.result,
        row.actor,
        row.delegator ?? null,
      ],
    ]);
    return Cursor.make(hash(encoded));
  });
  const anchors = yield* Effect.forEach(view.history, point);
  const cursor = anchors[0] ?? (yield* point(null));
  const offset = after && view.history.length ? anchors.indexOf(after) : -1;
  if (!after || offset < 0 || anchors.lastIndexOf(after) !== offset)
    return {
      operation,
      mode: "snapshot",
      cursor,
      events: [],
      snapshot: view,
    } as const;
  const events = view.history
    .slice(0, offset)
    .reverse()
    .filter((row) => row.operation === operation);
  return {
    operation,
    mode: "resumed",
    cursor,
    events,
    snapshot: view,
  } as const;
});
