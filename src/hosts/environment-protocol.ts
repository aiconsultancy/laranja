import { Option, Schema } from "effect";

import { EnvironmentQuery } from "./environment-contract.ts";
import { PhaseQuery } from "./environment-events.ts";

export const version = "2025-11-25";
export const id = Schema.Union([
  Schema.Int.check(
    Schema.isBetween({
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
  ),
  Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
]);
export const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(id),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
export const Empty = Schema.Record(Schema.String, Schema.Never);
export const RequestBody = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("initialize"),
    params: Schema.Struct({
      protocolVersion: Schema.Literal(version),
      capabilities: Schema.Record(Schema.String, Schema.Unknown),
      clientInfo: Schema.Struct({
        name: Schema.NonEmptyString,
        version: Schema.NonEmptyString,
      }),
    }),
  }),
  Schema.Struct({
    method: Schema.Literals(["ping", "tools/list"]),
    params: Schema.optionalKey(Empty),
  }),
  Schema.Struct({
    method: Schema.Literal("tools/call"),
    params: Schema.Union([
      Schema.Struct({
        name: Schema.Literal("get_environment"),
        arguments: Schema.optionalKey(EnvironmentQuery),
      }),
      Schema.Struct({
        name: Schema.Literal("get_environment_events"),
        arguments: PhaseQuery,
      }),
    ]),
  }),
]);

const json = Schema.fromJsonString(Schema.Unknown);
const decode = Schema.decodeOption(json);
const encode = Schema.encodeOption(json);
// Limit the rehearsal to JSON's ordinary serializer spelling. Whitespace
// outside strings is insignificant. Reject ambiguous duplicate keys before
// either endpoint can interpret different members of the same object.
export function parseRecoveryFrame(text: string) {
  const parsed = decode(text);
  if (Option.isNone(parsed)) return parsed;
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (part) =>
    part.startsWith('"') ? part : "",
  );
  return Option.filter(parsed, (raw) => Option.contains(encode(raw), compact));
}
