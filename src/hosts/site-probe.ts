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
  const measuredAt = yield* Clock.currentTimeMillis;
  const result = yield* inspect(client, origin, generation).pipe(
    Effect.timeout("10 seconds"),
    Effect.flatMap(Schema.decodeEffect(ObservationInput.fields.result)),
    Effect.orElseSucceed(() => ({ kind: "unreachable" }) as const),
  );
  return yield* Schema.decodeEffect(ObservationInput)({
    generation,
    current,
    target,
    measuredAt,
    result,
  }).pipe(Effect.mapError(unavailable));
});

// A coordinator observation must prove the generation as well as the bytes.
// An absent stylesheet counts only when the gateway confirms its generation.
export const inspectGeneration = Effect.fn("probe.production")(function* <E, F>(
  client: Client<E, F>,
  origin: typeof Origin.Type,
  generation: typeof Generation.Type,
) {
  if (generation === 0) return yield* unavailable();
  const measuredAt = yield* Clock.currentTimeMillis;
  const result = yield* inspect(client, origin, generation).pipe(
    Effect.timeout("10 seconds"),
    Effect.mapError(unavailable),
  );
  if (result.kind !== "served") return yield* unavailable();
  return { measuredAt, digest: result.digest };
});
