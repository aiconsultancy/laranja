import { Effect, Schema } from "effect";

import { initialState, State } from "../release/index.ts";
import { error, get } from "./preview-receipt.ts";
import { liveRelease } from "./release-history.ts";
import type { Store } from "./store.ts";

export const ReleaseServingTime = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("ReleaseServingTime"));
export interface ProductionRelease {
  readonly state: typeof State.Type;
  readonly servingBy?: typeof ReleaseServingTime.Type;
}

const decodeState = Schema.decodeEffect(Schema.fromJsonString(State), {
  onExcessProperty: "error",
});
const readRelease = Effect.fn("gateway.readRelease")(function* (store: Store) {
  const item = yield* get(store, "release");
  if (!item) return null;
  if (item.size > 65536) return yield* Effect.fail(error(503));
  const bytes = yield* Effect.tryPromise({
    try: () => item.arrayBuffer(),
    catch: () => error(503),
  });
  const body = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => error(503),
  });
  return { item, body };
});
export const readPilotRelease = Effect.fn("gateway.state")(function* (
  store: Store,
) {
  const saved = yield* readRelease(store);
  if (!saved)
    return { state: initialState, etag: undefined, release: undefined };
  const { item } = saved;
  const state = yield* decodeState(saved.body);
  // R2 supplies the timestamp for this same object version. Round forward to
  // the next second to cover upload metadata with whole-second precision.
  const uploaded = item.uploaded?.getTime();
  const time = Schema.is(ReleaseServingTime)(uploaded)
    ? (Math.floor(uploaded / 1000) + 1) * 1000
    : undefined;
  return {
    state,
    etag: item.etag,
    release: liveRelease(state, item),
    ...(Schema.is(ReleaseServingTime)(time) ? { servingBy: time } : {}),
  };
});
export const readProjectRelease = (
  store: Store,
): Effect.Effect<ProductionRelease, Response> =>
  readPilotRelease(store).pipe(
    Effect.mapError((e) => (e instanceof Response ? e : error(503))),
  );
export const servingState = Effect.fn("gateway.servingState")(function* (
  store: Store,
) {
  const item = yield* readRelease(store);
  if (!item) return null;
  return yield* decodeState(item.body);
});
