import type {
  DurableObjectNamespace,
  DurableObjectState,
  R2PutOptions,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Clock, Effect, Schema } from "effect";

import {
  decodeFence,
  encodeFence,
  initialState,
  State,
} from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import { HandoverApproval, hasExecution } from "./handover-approval.ts";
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
    "drop-pending",
    "replace-pending",
    "publish-pilot",
    "publish-after-provider",
    "switch-after-manifest",
    "occupy-during-proof",
    "publish-on-selection",
    "replace-on-selection",
    "replace-after-provider",
    "rewrite-pilot",
    "rewrite-on-order",
    "switch-during-proof",
    "replace-on-writer",
    "replace-rules",
    "strip-order-bom",
    "refresh-import-order",
    "refresh-import-window",
    "replace-receipt-order",
    "replace-receipt-rules",
    "fail-reopening",
    "lose-reopening",
    "late-reopening",
    "beat-reopening",
    "fence-reopening",
  ]),
);

function damage(
  kv: SyncKvStorage,
  fault: typeof Damage.Type,
  includeExecuted = false,
) {
  const approvals = Array.from(kv.list({ prefix: "handover:approval:" }));
  for (const [key, saved] of approvals) {
    if (!Schema.is(HandoverApproval)(saved)) continue;
    if (!includeExecuted && hasExecution(kv, saved.digest)) continue;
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
// - "drop-pending" and "replace-pending" disturb dispatch intent during provider readback.
// - "expire" and "corrupt" damage pending approvals on each provider read.
// - "expire-late" also damages retained decisions on the second order
//   check after that read, just before a step's final write.
// - "switch-after-manifest" advances the synthetic provider before the pointer write.
// - "publish-pilot" publishes a pilot pointer during candidate or retained proof reads.
// - "occupy-during-proof" inserts a conflicting manifest during those reads.
// - "*-on-selection" changes policy or pilot ownership at the final preflight lookup.
// - "*-after-provider" changes ownership or policy after a successful switch
//   or exact provider readback, before SQLite acknowledgement.
// - "rewrite-pilot" replaces the same pointer during proof verification.
// - "rewrite-on-order" does this during the following order check.
// - "switch-during-proof" advances the provider during a handover proof read.
// - "replace-on-writer" republishes CONTROL during the second direct writer check.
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
  private providerReads = 0;
  constructor(
    ctx: DurableObjectState,
    bindings: Omit<TrustedBindings, "PROVIDER"> & {
      PROVIDER: DurableObjectNamespace;
    },
  ) {
    const { CONTROL, HANDOVER, STORE } = bindings;
    const { kv } = ctx.storage;
    const provider = trialProvider(bindings.PROVIDER);
    const faultKey = (HANDOVER ?? ctx.id.name) + "/approval-fault";
    const rulesKey = (HANDOVER ?? ctx.id.name) + "/rules";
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
    const disturb = (
      name: string | undefined,
      target: typeof Target.Type | null,
    ) => {
      if (name === "drop-pending") kv.delete("pending");
      if (name === "replace-pending" && target)
        kv.put("pending", { ...target, operation: "other" });
    };
    const publishPilot = Effect.gen(function* () {
      const pilot = yield* Schema.encodeEffect(Schema.fromJsonString(State))(
        initialState,
      ).pipe(Effect.orDie);
      yield* Effect.promise(() => STORE.put("release", pilot));
      yield* Effect.promise(() => CONTROL.delete(faultKey));
    });
    let rewriteOnOrder = false;
    let selections = 0;
    const beforeRead = Effect.fnUntraced(function* (key: string) {
      if (
        key === ctx.id.name + "/proof/current" ||
        key.startsWith("verified/")
      ) {
        selections = 0;
        const active = yield* fault;
        if (active === "publish-pilot") yield* publishPilot;
        if (active === "rewrite-on-order") rewriteOnOrder = true;
        if (active === "switch-during-proof" && HANDOVER) {
          const { target } = yield* provider.read(Scope.make(HANDOVER));
          if (!target) return yield* Effect.die("Missing provider target");
          yield* provider.apply(
            target,
            Target.make({
              ...target,
              operation: Target.fields.operation.make("drift"),
              generation: Target.fields.generation.make(target.generation + 1),
            }),
            Effect.void,
          );
          yield* Effect.promise(() => CONTROL.delete(faultKey));
        }
        if (active === "occupy-during-proof") {
          const { _tag, generation } = yield* Schema.decodeUnknownEffect(
            Schema.Struct({ _tag: Schema.String, generation: Schema.Natural }),
          )(kv.get("state")).pipe(Effect.orDie);
          const manifest =
            "coordinator/" +
            ctx.id.name +
            "/manifests/" +
            (_tag === "recovering" ? generation : generation + 1) +
            ".json";
          yield* Effect.promise(() => STORE.put(manifest, "{}"));
          yield* Effect.promise(() => CONTROL.delete(faultKey));
        }
      }
      if (key.startsWith("changes/") && ++selections === 2) {
        const active = yield* fault;
        if (active === "publish-on-selection") yield* publishPilot;
        if (active === "replace-on-selection") yield* replaceRules;
      }
      if (
        HANDOVER &&
        ((key.startsWith("verified/") && (yield* fault) === "rewrite-pilot") ||
          (key === orderKey && rewriteOnOrder))
      ) {
        rewriteOnOrder = false;
        const item = yield* Effect.promise(() => STORE.get("release"));
        if (!item) return yield* Effect.die("Missing pilot");
        const pointer = yield* Effect.promise(() => item.text());
        yield* Effect.promise(() => STORE.put("release", pointer));
        yield* Effect.promise(() => CONTROL.delete(faultKey));
      }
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
        damage(kv, "expire", true);
    });
    const replaceRules = Effect.gen(function* () {
      const rules = yield* read(rulesKey);
      if (rules === undefined) return;
      yield* Effect.promise(() => CONTROL.put(rulesKey, rules));
      yield* Effect.promise(() => CONTROL.delete(faultKey));
    });
    const afterCheck = Effect.gen(function* () {
      if ((yield* fault) === "replace-rules") yield* replaceRules;
    });
    let armed = false;
    const writerRead = Effect.gen(function* () {
      if ((yield* fault) !== "replace-on-writer") return;
      armed = !armed;
      if (!armed) yield* replaceRules;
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
    const afterManifest = Effect.fnUntraced(function* (body: Uint8Array) {
      if ((yield* fault) !== "switch-after-manifest") return;
      const target = yield* Schema.decodeEffect(Schema.fromJsonString(Target))(
        new TextDecoder().decode(body),
      );
      yield* provider.apply(null, target, Effect.void);
    });
    super(ctx, {
      ...bindings,
      STORE: new Proxy(STORE, {
        get: (bucket, name) => {
          if (name === "get")
            return (key: string) =>
              key.startsWith("verified/") || key.startsWith("changes/")
                ? Effect.runPromise(beforeRead(key)).then(() => bucket.get(key))
                : bucket.get(key);
          if (name === "head")
            return (key: string) =>
              key === "release"
                ? bucket
                    .head(key)
                    .then((item) =>
                      Effect.runPromise(writerRead).then(() => item),
                    )
                : bucket.head(key);
          if (name === "put")
            return (
              key: string,
              body: string | Uint8Array,
              options?: R2PutOptions,
            ) => {
              if (typeof body === "string" && options?.customMetadata)
                return Effect.runPromise(reopen(key, body, options));
              const written = bucket.put(key, body, options);
              return typeof body !== "string" && key.includes("/manifests/")
                ? written.then((item) =>
                    Effect.runPromise(
                      afterManifest(body).pipe(Effect.as(item)),
                    ),
                  )
                : written;
            };
          return undefined;
        },
      }),
      CONTROL: new Proxy(CONTROL, {
        get: (bucket, name) => {
          if (name === "delete") return bucket.delete.bind(bucket);
          if (name === "get")
            return (key: string) =>
              Effect.runPromise(
                Effect.gen(function* () {
                  yield* beforeRead(key);
                  const item = yield* Effect.promise(() => bucket.get(key));
                  if (
                    !item ||
                    key !== orderKey ||
                    (yield* fault) !== "strip-order-bom"
                  )
                    return item;
                  // Simulate text normalization without changing the raw bytes.
                  return {
                    size: item.size,
                    version: item.version,
                    text: () =>
                      item.text().then((text) => text.replace(/^\uFEFF/u, "")),
                    arrayBuffer: () => item.arrayBuffer(),
                  };
                }),
              );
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
        apply: (...args) =>
          provider.apply(...args).pipe(
            Effect.tap(
              Effect.fnUntraced(function* (outcome) {
                if (outcome !== "applied") return;
                const active = yield* fault;
                disturb(active, args[1]);
                if (active === "replace-after-provider") yield* replaceRules;
                if (active === "publish-after-provider") yield* publishPilot;
              }),
            ),
          ),
        read: (scope) =>
          provider.read(scope).pipe(
            Effect.tap(({ target }) =>
              fault.pipe(
                Effect.tap(
                  Effect.fnUntraced(function* (name) {
                    if (name === "refresh-import-window") yield* replaceRules;
                    if (name !== "refresh-import-order") return;
                    const text = yield* read(orderKey);
                    if (text !== undefined)
                      yield* Effect.promise(() => CONTROL.put(orderKey, text));
                    yield* Effect.promise(() => CONTROL.delete(faultKey));
                  }),
                ),
                Effect.map((name) => {
                  this.providerReads++;
                  checks = 0;
                  disturb(name, target);
                  if (Schema.is(Damage)(name)) damage(kv, name);
                }),
              ),
            ),
          ),
      },
    });
  }

  // Synthetic time is supplied only by the isolated fixture. The command
  // can reach a deadline on entry or at the first or second synchronous
  // check, or only once dispatch intent has been persisted.
  protected override signedResponse(request: Request) {
    const response = super.signedResponse(request);
    const reads = () => this.providerReads;
    const { CONTROL } = this.bindings;
    const { kv } = this.ctx.storage;
    const key = this.ctx.id.name + "/fixture-time";
    return Effect.gen(function* () {
      const row = yield* Effect.promise(() => CONTROL.get(key));
      if (!row) return yield* response;
      const { at, phase } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          at: Schema.Natural,
          phase: Schema.Literals([
            "command",
            "commit",
            "second",
            "pending",
            "after-provider",
          ]),
        }),
      )(yield* Effect.promise(() => row.json())).pipe(Effect.orDie);
      yield* Effect.promise(() => CONTROL.delete(key));
      const clock = yield* Clock.Clock;
      let first = phase === "second";
      const initial = reads();
      return yield* response.pipe(
        Effect.provideService(Clock.Clock, {
          currentTimeMillis: Effect.suspend(() =>
            phase === "command" ||
            (phase === "after-provider" && reads() !== initial)
              ? Effect.succeed(at)
              : clock.currentTimeMillis,
          ),
          currentTimeMillisUnsafe: () => {
            if (phase === "after-provider")
              return reads() === initial ? clock.currentTimeMillisUnsafe() : at;
            if (phase === "pending" && kv.get("pending") === undefined)
              return clock.currentTimeMillisUnsafe();
            if (!first) return at;
            first = false;
            return clock.currentTimeMillisUnsafe();
          },
          currentTimeNanos: clock.currentTimeNanos,
          currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
          monotonicTimeNanos: clock.monotonicTimeNanos,
          monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
          sleep: (duration) => clock.sleep(duration),
        }),
      );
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
        // A restart may follow immediately. Wait for persistence and
        // reject an incomplete fixture before testing any signed command.
        return this.ctx.storage.sync().then(() => {
          const loaded = new Map(kv.list());
          const keys = Object.keys(value);
          return new Response(null, {
            status:
              loaded.size === keys.length &&
              keys.every((key) => loaded.has(key))
                ? 200
                : 500,
          });
        });
      });
    if (request.method !== "GET") return super.fetch(request);
    return Promise.resolve(Response.json(Object.fromEntries(kv.list())));
  }
}
