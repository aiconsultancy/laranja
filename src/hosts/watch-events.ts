import { Clock, Effect, Schema } from "effect";

import { EventQuery, readEvents, type EventPage } from "./change-events.ts";
import type { ChangeQuery, Comparison } from "./hosted-change.ts";

const waitSeconds = Schema.Int.check(
  Schema.isBetween({ minimum: 0, maximum: 15 }),
).pipe(Schema.brand("EventWaitSeconds"));
export const WatchQuery = Schema.Struct({
  ...EventQuery.fields,
  waitSeconds: Schema.optionalKey(waitSeconds),
});

const unavailable = () =>
  new Response(null, { status: 503, headers: { "Cache-Control": "no-store" } });

// A comparison revalidates every preview. Bound both elapsed time and the
// number of reads. The gateway authorises each read against the request.
export const watchEvents = Effect.fn("change.watch")(
  function* (
    input: typeof WatchQuery.Type,
    read: (
      query: typeof ChangeQuery.Type,
    ) => Effect.Effect<typeof Comparison.Type, Response>,
  ): Effect.fn.Return<typeof EventPage.Type, Response> {
    const budget = (input.waitSeconds ?? 0) * 1000;
    const deadline = (yield* Clock.currentTimeMillis) + budget;
    const interval = 5000;
    for (let checks = 0; ; checks++) {
      const current = yield* read({ changeId: input.changeId });
      const page = yield* readEvents(current, input.after).pipe(
        Effect.mapError(unavailable),
      );
      const remaining = deadline - (yield* Clock.currentTimeMillis);
      if (
        page.mode !== "current" ||
        remaining <= 0 ||
        checks * interval >= budget
      )
        return page;
      yield* Effect.sleep(Math.min(interval, remaining));
    }
  },
  Effect.timeoutOrElse({
    duration: "20 seconds",
    orElse: () => Effect.fail(unavailable()),
  }),
);
