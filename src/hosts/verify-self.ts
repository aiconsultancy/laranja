import { Effect, Schema, Stream } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { GatewayVersionReply, type Version } from "./gateway-version.ts";

const unconfirmed = () => PlanError.make({ phase: "verify-self" });
const requiredMatches = 5;
const probeSpacingMillis = 1250;
const maxAttempts = 16;
const reply = Schema.decodeEffect(Schema.fromJsonString(GatewayVersionReply), {
  onExcessProperty: "error",
});

export const readGatewayVersion = Effect.fn("verifySelf.read")(function* <E>(
  status: number,
  stream: Stream.Stream<Uint8Array, E>,
) {
  if (status === 404) return null;
  if (status !== 200 && status !== 500) return yield* unconfirmed();
  const bytes = new Uint8Array(256);
  const size = yield* Stream.runFoldEffect(
    stream,
    () => 0,
    (size, chunk) => {
      const total = size + chunk.byteLength;
      if (total > bytes.byteLength) return Effect.fail(unconfirmed());
      return Effect.sync(() => {
        bytes.set(chunk, size);
        return total;
      });
    },
  );
  const body = new TextDecoder().decode(bytes.subarray(0, size));
  if (status === 500) {
    if (body.trim() === "error code: 1104") return null;
    return yield* unconfirmed();
  }
  const result = yield* reply(body).pipe(Effect.mapError(unconfirmed));
  return result.version;
});

export const observeVersion = Effect.fn("verifySelf.observe")(function* <E>(
  version: typeof Version.Type,
  read: Effect.Effect<typeof Version.Type | null, E>,
) {
  let matches = 0;
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    if (attempt > 0) yield* Effect.sleep(probeSpacingMillis);
    matches = (yield* read) === version ? matches + 1 : 0;
    if (matches === requiredMatches) {
      return {
        observation: "gateway-version" as const,
        version,
        consecutiveMatches: matches,
        minimumObservationMillis: (requiredMatches - 1) * probeSpacingMillis,
      };
    }
  }
  return yield* unconfirmed();
});
