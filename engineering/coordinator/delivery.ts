import { Schema } from "effect";

import { Change, Generation, Scope } from "./environment.ts";

export const Target = Schema.Struct({
  scope: Scope,
  operation: Change.fields.operation,
  generation: Generation,
  plan: Change.fields.plan,
});
