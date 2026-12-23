import { Schema } from "effect";

export class ReleaseError extends Schema.TaggedError<ReleaseError>()(
  "ReleaseError",
  {
    reason: Schema.Literals([
      "stale-generation",
      "verifier-not-independent",
      "evidence-missing",
      "evidence-mismatch",
      "preview-missing",
      "preview-expired",
      "receipt-mismatch",
      "already-current",
      "no-rollback-target",
      "unavailable",
    ]),
  },
) {}
