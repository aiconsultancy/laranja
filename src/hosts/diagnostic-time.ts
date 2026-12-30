import { Schema } from "effect";

export const Timestamp = Schema.Int.check(
  Schema.isBetween({ minimum: 1, maximum: 8_640_000_000_000_000 }),
).pipe(Schema.brand("DiagnosticTimestamp"));
