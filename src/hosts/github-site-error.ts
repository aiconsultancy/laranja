import { Schema } from "effect";

import { ImportFailure } from "./import-failure.ts";

export class SiteError extends Schema.TaggedError<SiteError>()("SiteError", {
  message: Schema.String,
  reason: Schema.optionalKey(ImportFailure),
}) {}

export const apiUnavailable = () =>
  SiteError.make({ message: "GitHub is unavailable. Try again later." });
