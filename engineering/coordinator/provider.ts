import { type Effect, Schema } from "effect";

import type { Target } from "./delivery.ts";
import type { Scope } from "./environment.ts";

export class ProviderUnavailable extends Schema.TaggedError<ProviderUnavailable>()(
  "ProviderUnavailable",
  { phase: Schema.Literals(["read", "switch"]), cause: Schema.Defect() },
) {}

export interface Provider {
  readonly read: (
    scope: typeof Scope.Type,
  ) => Effect.Effect<
    { readonly target: typeof Target.Type | null },
    ProviderUnavailable
  >;
  readonly apply: (
    previous: typeof Target.Type | null,
    target: typeof Target.Type,
    beforeWrite: Effect.Effect<void, Response>,
  ) => Effect.Effect<"applied" | "conflict", ProviderUnavailable | Response>;
}
