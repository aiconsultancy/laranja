import type { DurableObjectState, R2Bucket } from "@cloudflare/workers-types";
import { Effect } from "effect";

import { TrustedHost as Host } from "./host.ts";
import type { TrustedBindings } from "./migration.ts";
import { readOrigin, applyOrigin } from "./static-origin.ts";

export class TrustedHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & { PROVIDER: R2Bucket },
  ) {
    const bucket = bindings.PROVIDER;
    super(ctx, {
      ...bindings,
      PROVIDER: {
        read: (scope) =>
          readOrigin(bucket, scope).pipe(Effect.map((target) => ({ target }))),
        apply: (previous, target, beforeWrite) =>
          applyOrigin(bucket, previous, target, beforeWrite),
      },
    });
  }
}
