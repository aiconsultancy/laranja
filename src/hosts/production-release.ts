import { Effect, Schema } from "effect";

import { decodeFence, initialState, State } from "../release/index.ts";
import type { ConnectedEnvironment } from "./environment-binding.ts";
import { ReleaseServingTime } from "./environment-contract.ts";
import { error, get } from "./preview-receipt.ts";
import type { Store } from "./store.ts";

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
  return { body, etag: item.etag, uploaded: item.uploaded };
});
export const readPilotRelease = Effect.fn("gateway.state")(function* (
  store: Store,
) {
  const item = yield* readRelease(store);
  if (!item) return { state: initialState, etag: undefined };
  const state = yield* decodeState(item.body).pipe(
    Effect.catchTag("SchemaError", () =>
      decodeFence(item.body).pipe(Effect.andThen(Effect.fail(error(409)))),
    ),
  );
  // R2 supplies the timestamp for this same object version. Round forward to
  // the next second to cover upload metadata with whole-second precision.
  const uploaded = item.uploaded?.getTime();
  const time = Schema.is(ReleaseServingTime)(uploaded)
    ? (Math.floor(uploaded / 1000) + 1) * 1000
    : undefined;
  return {
    state,
    etag: item.etag,
    ...(Schema.is(ReleaseServingTime)(time) ? { servingBy: time } : {}),
  };
});
export const readProjectRelease = (
  store: Store,
  environment: ConnectedEnvironment,
) =>
  environment?.status ??
  readPilotRelease(store).pipe(
    Effect.mapError((e) => (e instanceof Response ? e : error(503))),
  );
export const servingState = Effect.fn("gateway.servingState")(function* (
  store: Store,
) {
  const item = yield* readRelease(store);
  if (!item) return null;
  const { body } = item;
  const state = yield* decodeState(body).pipe(
    Effect.catchTag("SchemaError", () =>
      Effect.map(decodeFence(body), (fence) => fence.pointer),
    ),
  );
  return state;
});
