import type {
  DurableObjectNamespace,
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { HandoverApproval } from "./handover-approval.ts";
import { currentHandover } from "./handover.ts";
import { TrustedHost as Host } from "./host.ts";
import type { TrustedBindings } from "./migration.ts";
import { Expiry } from "./permissions.ts";
import { trialProvider } from "./trial-provider.ts";
export { TrialProvider } from "./trial-provider.ts";

const Fault = Schema.fromJsonString(
  Schema.Literals(["expire", "corrupt", "expire-reopening"]),
);

function damage(kv: SyncKvStorage, fault: typeof Fault.Type) {
  const approvals = Array.from(kv.list({ prefix: "handover:approval:" }));
  for (const [key, saved] of approvals) {
    if (!Schema.is(HandoverApproval)(saved)) continue;
    const { authority } = saved;
    kv.put(
      key,
      fault === "corrupt"
        ? { ...saved, unexpected: true }
        : { ...saved, authority: { ...authority, expires: Expiry.make(1) } },
    );
  }
}

// Test entry point only. While CONTROL holds <scope>/approval-fault, stored
// approvals are damaged after a step has passed its first approval check.
// "expire" and "corrupt" act on each provider read. "expire-reopening" acts on
// the first order read after Restore commits to SQLite. GET returns the
// object's whole storage so a test can prove what a command left unchanged.
export class TrustedHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & {
      PROVIDER: DurableObjectNamespace;
    },
  ) {
    const { CONTROL, HANDOVER } = bindings;
    const { kv } = ctx.storage;
    const provider = trialProvider(bindings.PROVIDER);
    const damageDuring = Effect.fnUntraced(function* (reopening: boolean) {
      const item = yield* Effect.promise(() =>
        CONTROL.get(HANDOVER + "/approval-fault"),
      );
      if (!item) return;
      const fault = yield* Schema.decodeEffect(Fault)(
        yield* Effect.promise(() => item.text()),
      ).pipe(Effect.orDie);
      if (reopening === (fault === "expire-reopening")) damage(kv, fault);
    });
    super(ctx, {
      ...bindings,
      CONTROL: new Proxy(CONTROL, {
        get: (bucket, name) => {
          if (name === "head") return (key: string) => bucket.head(key);
          if (name !== "get") return undefined;
          return (key: string) =>
            currentHandover(kv)?.writer === "pilot"
              ? Effect.runPromise(damageDuring(true)).then(() =>
                  bucket.get(key),
                )
              : bucket.get(key);
        },
      }),
      PROVIDER: {
        ...provider,
        read: (scope) =>
          provider.read(scope).pipe(Effect.tap(() => damageDuring(false))),
      },
    });
  }

  override fetch(request: Request) {
    if (request.method !== "GET") return super.fetch(request);
    const { kv } = this.ctx.storage;
    return Promise.resolve(Response.json(Object.fromEntries(kv.list())));
  }
}
