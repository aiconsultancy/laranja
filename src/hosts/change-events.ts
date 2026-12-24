import { Effect, Schema } from "effect";

import {
  ChangeQuery,
  ChangeSequence,
  ChangeStreamId,
  Comparison,
  DecisionEvent,
} from "./hosted-change.ts";
import { hash } from "./import-site.ts";

const ViewDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("ChangeViewDigest"),
);
export const EventCursor = Schema.Struct({
  ...ChangeQuery.fields,
  streamId: Schema.optionalKey(ChangeStreamId),
  scope: Comparison.fields.scope,
  proposalDigest: Comparison.fields.proposalDigest,
  sequence: ChangeSequence,
  viewDigest: ViewDigest,
});
export const EventQuery = Schema.Struct({
  ...ChangeQuery.fields,
  after: Schema.optionalKey(EventCursor),
});
export const EventPage = Schema.Struct({
  mode: Schema.Literals(["snapshot", "decisions", "current"]),
  cursor: EventCursor,
  events: Schema.Array(DecisionEvent),
  snapshot: Schema.optionalKey(Comparison),
}).check(
  Schema.makeFilter(({ mode, snapshot, events }) => {
    switch (mode) {
      case "current":
        return !snapshot && events.length === 0;
      case "snapshot":
        return !!snapshot && events.length === 0;
      case "decisions":
        return !!snapshot && events.length > 0;
    }
  }),
);
const sameScope = Schema.toEquivalence(Comparison.fields.scope);

// The existing journal retains decisions, but supersedes earlier source reports
// and preview checks. Never present a partial suffix as a complete replay.
export const readEvents = Effect.fn("change.events")(function* (
  view: typeof Comparison.Type,
  after: typeof EventCursor.Type | undefined,
) {
  const {
    scope,
    sequence,
    proposalDigest,
    proposal: { changeId },
  } = view;
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Comparison))(
    view,
  );
  const cursor = {
    scope,
    sequence,
    proposalDigest,
    changeId,
    ...(view.streamId ? { streamId: view.streamId } : {}),
    viewDigest: ViewDigest.make(hash(encoded)),
  };
  const snapshot = {
    mode: "snapshot",
    cursor,
    events: [],
    snapshot: view,
  } as const;
  if (
    !after ||
    !view.streamId ||
    after.streamId !== view.streamId ||
    after.changeId !== changeId ||
    !sameScope(scope, after.scope) ||
    proposalDigest !== after.proposalDigest ||
    after.sequence > sequence
  )
    return snapshot;
  // A permission change or an expired ticket can alter the view without a write.
  if (after.sequence === sequence)
    return after.viewDigest === cursor.viewDigest
      ? ({ mode: "current", cursor, events: [] } as const)
      : snapshot;
  const events = view.history?.filter(
    (event) => event.sequence > after.sequence,
  );
  if (
    !events ||
    events.length !== sequence - after.sequence ||
    !events.every(
      (event, index) => event.sequence === after.sequence + index + 1,
    )
  )
    return snapshot;
  return { mode: "decisions", cursor, events, snapshot: view } as const;
});
