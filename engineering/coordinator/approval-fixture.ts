import type {
  DurableObjectNamespace,
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { HandoverApproval } from "./handover-approval.ts";
import { TrustedHost as Host } from "./host.ts";
import type { TrustedBindings } from "./migration.ts";
import { Expiry } from "./permissions.ts";
import { trialProvider } from "./trial-provider.ts";
export { TrialProvider } from "./trial-provider.ts";

const Fault = Schema.fromJsonString(Schema.Literals(["expire", "corrupt"]));

function damage(kv: SyncKvStorage, fault: typeof Fault.Type) {
  const approvals = Array.from(kv.list({ prefix: "handover:approval:" }));
  for (const [key, saved] of approvals) {
    if (!Schema.is(HandoverApproval)(saved)) continue;
    const { authority } = saved;
    kv.put(
      key,
      fault === "expire"
        ? { ...saved, authority: { ...authority, expires: Expiry.make(1) } }
        : { ...saved, unexpected: true },
    );
  }
}

// Test entry point only. While CONTROL holds <scope>/approval-fault, each
// provider read damages the stored approvals. A handover reads the provider
// after its first approval check and before its rechecks. GET returns the
// object's whole storage so a test can prove what a command left unchanged.
export class TrustedHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & {
      PROVIDER: DurableObjectNamespace;
    },
  ) {
    const { CONTROL } = bindings;
    const provider = trialProvider(bindings.PROVIDER);
    super(ctx, {
      ...bindings,
      PROVIDER: {
        ...provider,
        read: Effect.fnUntraced(function* (scope) {
          const found = yield* provider.read(scope);
          const fault = yield* Effect.promise(() =>
            CONTROL.get(scope + "/approval-fault").then((item) => item?.text()),
          );
          if (fault !== undefined)
            damage(
              ctx.storage.kv,
              yield* Schema.decodeEffect(Fault)(fault).pipe(Effect.orDie),
            );
          return found;
        }),
      },
    });
  }

  override fetch(request: Request) {
    if (request.method !== "GET") return super.fetch(request);
    const { kv } = this.ctx.storage;
    return Promise.resolve(Response.json(Object.fromEntries(kv.list())));
  }
}
