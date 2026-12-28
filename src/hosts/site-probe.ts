import { Clock, Effect, Schema, type Scope, Stream } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import type { Generation } from "../release/index.ts";
import { bundleDigest } from "./import-site.ts";
import { ObservationInput, type ObservationView } from "./observation.ts";
import type { Origin } from "./release-origin.ts";

type Client<E, F> = {
  readonly get: (url: string) => Effect.Effect<
    {
      readonly status: number;
      readonly headers?: Readonly<Record<string, string>>;
      readonly stream: Stream.Stream<Uint8Array, F>;
    },
    E,
    Scope.Scope
  >;
};

const unavailable = () => PlanError.make({ phase: "release" });
const requiredSamples = 5;
const probeSpacingMillis = 1250;
const lastStartMillis = 15 * probeSpacingMillis;
const unreachable = { kind: "unreachable" } as const;
const decodeResult = Schema.decodeEffect(ObservationInput.fields.result);
const decodeStart = Schema.decodeEffect(ObservationInput.fields.measuredAt);
const sameResult = Schema.toEquivalence(ObservationInput.fields.result);
const monotonicMillis = Effect.map(Clock.monotonicTimeNanos, (nanos) =>
  Number(nanos / 1_000_000n),
);

const read = Effect.fn("probe.read")(function* <E, F>(
  client: Client<E, F>,
  url: string,
  destination: Uint8Array,
  generation: typeof Generation.Type,
  optional = false,
) {
  const response = yield* client.get(url);
  const servedGeneration = response.headers?.["x-laranja-generation"];
  const confirmsContent =
    response.status === 200 || (optional && response.status === 404);
  if (
    (confirmsContent || servedGeneration !== undefined) &&
    servedGeneration !== String(generation)
  )
    return yield* unavailable();
  if (response.status !== 200) return response.status;
  const length = yield* Stream.runFoldEffect(
    response.stream,
    () => 0,
    (offset, chunk) => {
      const next = offset + chunk.byteLength;
      if (next > destination.byteLength) return Effect.fail(unavailable());
      return Effect.sync(() => {
        destination.set(chunk, offset);
        return next;
      });
    },
  );
  return destination.subarray(0, length);
}, Effect.scoped);

const inspect = Effect.fn("probe.inspect")(function* <E, F>(
  client: Client<E, F>,
  origin: typeof Origin.Type,
  generation: typeof Generation.Type,
) {
  const bytes = new Uint8Array(2 * 1024 * 1024);
  const html = yield* read(client, origin + "/", bytes, generation);
  if (typeof html === "number")
    return { kind: "failed", status: html } as const;
  const css = yield* read(
    client,
    origin + "/styles.css",
    bytes.subarray(html.byteLength),
    generation,
    true,
  );
  if (typeof css === "number" && css !== 404)
    return { kind: "failed", status: css } as const;
  return {
    kind: "served",
    digest: bundleDigest(html, css === 404 ? null : css),
  } as const;
});

// Bound when a sample may start, not the whole window, so a slow site keeps
// every completed sample. The last one ends inside the 30-second transport limit.
// Wall time stamps the report but cannot stretch or cut the window if it moves.
const sampleWindow = Effect.fn("probe.window")(function* <E, F>(
  client: Client<E, F>,
  origin: typeof Origin.Type,
  generation: typeof Generation.Type,
  expected: typeof ObservationInput.Type.current,
) {
  const sample = inspect(client, origin, generation).pipe(
    Effect.flatMap(decodeResult),
    Effect.timeout("10 seconds"),
    Effect.orElseSucceed(() => unreachable),
  );
  const openedAt = yield* monotonicMillis;
  let measuredAt = yield* Clock.currentTimeMillis;
  let latest: typeof ObservationInput.Type.result = unreachable;
  let samples = 0;
  let repeats = 0;
  let agreed = false;
  while (!agreed) {
    const startedAt = yield* monotonicMillis;
    if (startedAt - openedAt > lastStartMillis) break;
    measuredAt = yield* Clock.currentTimeMillis;
    const current = yield* sample;
    samples++;
    repeats = sameResult(current, latest) ? repeats + 1 : 1;
    latest = current;
    agreed =
      repeats >= requiredSamples &&
      current.kind === "served" &&
      current.digest === expected;
    const elapsed = (yield* monotonicMillis) - startedAt;
    if (!agreed) yield* Effect.sleep(Math.max(0, probeSpacingMillis - elapsed));
  }
  // A route can lag behind the version it reports. Only a mismatch repeated in
  // every sample describes the site.
  const unchanged = samples >= requiredSamples && repeats === samples;
  return {
    agreed,
    measuredAt: yield* decodeStart(measuredAt).pipe(
      Effect.mapError(unavailable),
    ),
    result: agreed || unchanged ? latest : unreachable,
  };
});

// Use the uncredentialled, redirect-rejecting client for the public origin.
// Transport failures and redirects are inconclusive, never proof of bad bytes.
export const probeSite = Effect.fn("probe.site")(function* <E, F>(
  client: Client<E, F>,
  origin: typeof Origin.Type,
  view: typeof ObservationView.Type,
) {
  const { generation, current, target, canReport } = view;
  if (origin !== view.origin || !canReport || !current)
    return yield* unavailable();
  const { measuredAt, result } = yield* sampleWindow(
    client,
    origin,
    generation,
    current,
  );
  return yield* Schema.decodeEffect(ObservationInput)({
    generation,
    current,
    target,
    measuredAt,
    result,
  }).pipe(Effect.mapError(unavailable));
});

// A negative report is final. Only a separate confirmation of an exact
// mismatch can use the full window's unanimous wrong digest.
export const inspectGeneration = Effect.fn("probe.production")(function* <E, F>(
  client: Client<E, F>,
  origin: typeof Origin.Type,
  generation: typeof Generation.Type,
  expected: typeof ObservationInput.Type.current,
  mismatch?: typeof ObservationInput.Type.current,
) {
  if (generation === 0 || mismatch === expected) return yield* unavailable();
  const { agreed, measuredAt, result } = yield* sampleWindow(
    client,
    origin,
    generation,
    expected,
  );
  if (result.kind !== "served" || result.digest !== (mismatch ?? expected))
    return yield* unavailable();
  return { observedAt: measuredAt, healthy: agreed };
});
