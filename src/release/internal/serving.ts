import { Effect, Schema } from "effect";

import { ReleaseError } from "../errors.ts";
import { State } from "../schemas.ts";

export const fenceMaxSize = 1024;
const SourceVersion = Schema.NonEmptyString.check(
  Schema.isMaxLength(256),
  Schema.makeFilter((version) => !/[^!-~]/.test(version)),
).pipe(Schema.brand("PilotSourceVersion"));

// Keeping the pointer nested makes the marker unreadable as a release State.
const Fence = Schema.TaggedStruct("PilotWriterFence", {
  version: SourceVersion,
  pointer: State.check(Schema.makeFilter(({ current }) => current !== null)),
});
const codec = Schema.String.check(Schema.isMaxLength(fenceMaxSize)).pipe(
  Schema.decodeTo(Schema.fromJsonString(Fence)),
);
const strict = { onExcessProperty: "error" } as const;
const encode = Schema.encodeEffect(codec, strict);

export const encodeFence = Effect.fnUntraced(function* (
  version: string,
  pointer: typeof State.Type,
) {
  return yield* encode({
    _tag: "PilotWriterFence",
    version: yield* Schema.decodeEffect(SourceVersion)(version),
    pointer,
  });
});

export const decodeFence = Effect.fnUntraced(function* (body: string) {
  const fence = yield* Schema.decodeEffect(codec, strict)(body);
  // Comparing the canonical encoding also rejects duplicate JSON keys.
  if ((yield* encode(fence)) !== body)
    return yield* ReleaseError.make({ reason: "unavailable" });
  return fence;
});
