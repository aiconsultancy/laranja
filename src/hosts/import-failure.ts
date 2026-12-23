import { Schema } from "effect";

export const ImportFailure = Schema.Literals([
  "github-rate-limit",
  "github-refused",
]);
