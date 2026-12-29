import type {
  DurableObjectNamespace,
  DurableObjectState,
  R2PutOptions,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Schema } from "effect";

import { decodeFence, encodeFence } from "../../src/release/index.ts";
import { HandoverApproval } from "./handover-approval.ts";
import { TrustedHost as Host } from "./host.ts";
import type { TrustedBindings } from "./migration.ts";
import { Expiry } from "./permissions.ts";
import { trialProvider } from "./trial-provider.ts";
export { TrialProvider } from "./trial-provider.ts";

const Damage = Schema.Literals(["expire", "corrupt"]);
const Fault = Schema.fromJsonString(
  Schema.Literals([
    ...Damage.literals,
    "expire-late",
    "replace-rules",
    "replace-receipt-order",
    "replace-receipt-rules",
    "fail-reopening",
    "lose-reopening",
    "late-reopening",
    "beat-reopening",
    "fence-reopening",
  ]),
);

function damage(kv: SyncKvStorage, fault: typeof Damage.Type) {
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

// Test entry point only. CONTROL can hold one <scope>/approval-fault, which
// acts after a step has passed its first approval check.
// - "expire" and "corrupt" damage stored approvals on each provider read.
// - "expire-late" expires them on the second order check after that read, which
//   is the last check before a step's final write.
// - "replace-rules" lands after the next check has read the old rules.
// - "replace-receipt-*" rewrites the selected CONTROL object immediately
//   before the inspection rechecks it, keeping the bytes identical.
// - "fail-reopening" holds back the write that reopens the pilot.
// - "lose-reopening" drops R2's confirmation of that write.
// - "late-reopening" lands the write that was held back just before it.
// - "beat-reopening" writes the same bytes by hand just before it.
// - "fence-reopening" closes the pilot with a new recovery fence just before it.
// GET returns the object's whole storage so a test can prove what a command
// left unchanged.
export class TrustedHost extends Host {
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & {
      PROVIDER: DurableObjectNamespace;
    },
  ) {
    const { CONTROL, HANDOVER, STORE } = bindings;
    const { kv } = ctx.storage;
    const provider = trialProvider(bindings.PROVIDER);
    const faultKey = HANDOVER + "/approval-fault";
    const rulesKey = HANDOVER + "/rules";
    const orderKey = HANDOVER + "/handover";
    let checks = 0;
    let inspectionReads = 0;
    let heldBack: Effect.Effect<unknown> | undefined;
    const read = Effect.fnUntraced(function* (key: string) {
      const item = yield* Effect.promise(() => CONTROL.get(key));
      return item ? yield* Effect.promise(() => item.text()) : undefined;
    });
    const fault = Effect.gen(function* () {
      const text = yield* read(faultKey);
      return text === undefined
        ? undefined
        : yield* Schema.decodeEffect(Fault)(text).pipe(Effect.orDie);
    });
    const beforeRead = Effect.fnUntraced(function* (key: string) {
      if (key === HANDOVER + "/handover-receipt" && ++inspectionReads === 2) {
        const active = yield* fault;
        if (
          active === "replace-receipt-order" ||
          active === "replace-receipt-rules"
        ) {
          const changed = active === "replace-receipt-order" ? key : rulesKey;
          const text = yield* read(changed);
          if (text !== undefined)
            yield* Effect.promise(() => CONTROL.put(changed, text));
        }
      }
      if (key !== orderKey) return;
      checks++;
      if (checks === 2 && (yield* fault) === "expire-late")
        damage(kv, "expire");
    });
    const afterCheck = Effect.gen(function* () {
      if ((yield* fault) !== "replace-rules") return;
      const rules = yield* read(rulesKey);
      if (rules === undefined) return;
      yield* Effect.promise(() => CONTROL.put(rulesKey, rules));
      yield* Effect.promise(() => CONTROL.delete(faultKey));
    });
    const reopen = Effect.fnUntraced(function* (
      name: string,
      body: string,
      options: R2PutOptions,
    ) {
      const active = yield* fault;
      const write = Effect.promise(() => STORE.put(name, body, options));
      if (active === "fail-reopening") {
        heldBack = write;
        return yield* Effect.die("R2 write not sent");
      }
      if (active === "late-reopening" && !(heldBack && (yield* heldBack)))
        return yield* Effect.die("The held-back write did not land");
      if (active === "beat-reopening")
        yield* Effect.promise(() => STORE.put(name, body));
      if (active === "fence-reopening") {
        const item = yield* Effect.promise(() => STORE.get(name));
        if (!item) return yield* Effect.die("Missing fence");
        const text = yield* Effect.promise(() => item.text());
        const { pointer } = yield* decodeFence(text).pipe(Effect.orDie);
        const recovery = yield* encodeFence("recovery-1", pointer).pipe(
          Effect.orDie,
        );
        yield* Effect.promise(() => STORE.put(name, recovery));
      }
      const saved = yield* write;
      if (active === "lose-reopening")
        return yield* Effect.die("R2 confirmation lost");
      return saved;
    });
    super(ctx, {
      ...bindings,
      STORE: new Proxy(STORE, {
        get: (bucket, name) => {
          if (name === "get") return (key: string) => bucket.get(key);
          if (name === "put")
            return (key: string, body: string, options?: R2PutOptions) =>
              options?.customMetadata
                ? Effect.runPromise(reopen(key, body, options))
                : bucket.put(key, body, options);
          return undefined;
        },
      }),
      CONTROL: new Proxy(CONTROL, {
        get: (bucket, name) => {
          if (name === "get")
            return (key: string) =>
              Effect.runPromise(beforeRead(key)).then(() => bucket.get(key));
          if (name === "head")
            return (key: string) =>
              bucket
                .head(key)
                .then((item) => Effect.runPromise(afterCheck).then(() => item));
          return undefined;
        },
      }),
      PROVIDER: {
        ...provider,
        read: (scope) =>
          provider.read(scope).pipe(
            Effect.tap(() =>
              fault.pipe(
                Effect.map((name) => {
                  checks = 0;
                  if (Schema.is(Damage)(name)) damage(kv, name);
                }),
              ),
            ),
          ),
      },
    });
  }

  override fetch(request: Request) {
    const { kv } = this.ctx.storage;
    // Only the disposable Miniflare fixture can load a synthetic history.
    if (
      request.method === "PUT" &&
      new URL(request.url).pathname === "/fixture-snapshot"
    )
      return request.json().then((value: unknown) => {
        if (!Schema.is(Schema.Record(Schema.String, Schema.Unknown))(value))
          return new Response(null, { status: 400 });
        this.ctx.storage.transactionSync(() => {
          for (const [key] of Array.from(kv.list())) kv.delete(key);
          for (const [key, row] of Object.entries(value)) kv.put(key, row);
        });
        return new Response(null);
      });
    if (request.method !== "GET") return super.fetch(request);
    return Promise.resolve(Response.json(Object.fromEntries(kv.list())));
  }
}
