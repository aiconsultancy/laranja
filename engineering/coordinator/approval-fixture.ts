import type {
  DurableObjectNamespace,
  DurableObjectState,
  R2PutOptions,
} from "@cloudflare/workers-types";
import { Clock, Effect, Schema } from "effect";

import { initialState, State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { TrustedHost as Host } from "./host.ts";
import { trialProvider } from "./trial-provider.ts";
import type { TrustedBindings } from "./writer.ts";
export { TrialProvider } from "./trial-provider.ts";

const Fault = Schema.fromJsonString(
  Schema.Literals([
    "drop-pending",
    "replace-pending",
    "publish-gateway",
    "publish-after-provider",
    "switch-after-manifest",
    "occupy-during-proof",
    "publish-on-selection",
    "replace-on-selection",
    "replace-after-provider",
    "replace-on-writer",
  ]),
);

// Test entry point only. CONTROL can hold one <scope>/approval-fault, which
// acts while a signed command is being checked or delivered.
// - "drop-pending" and "replace-pending" disturb dispatch intent during provider readback.
// - "switch-after-manifest" advances the synthetic provider before the pointer write.
// - "publish-gateway" writes a gateway-owned release during candidate or retained proof reads.
// - "occupy-during-proof" inserts a conflicting manifest during those reads.
// - "*-on-selection" changes policy or writer ownership at the final preflight lookup.
// - "*-after-provider" changes ownership or policy after a successful switch
//   or exact provider readback, before SQLite acknowledgement.
// - "replace-on-writer" republishes CONTROL during the second direct writer check.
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
    const { CONTROL, STORE } = bindings;
    const { kv } = ctx.storage;
    const provider = trialProvider(bindings.PROVIDER);
    const faultKey = ctx.id.name + "/approval-fault";
    const rulesKey = ctx.id.name + "/rules";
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
    const publishGateway = Effect.gen(function* () {
      const pointer = yield* Schema.encodeEffect(Schema.fromJsonString(State))(
        initialState,
      ).pipe(Effect.orDie);
      yield* Effect.promise(() => STORE.put("release", pointer));
      yield* Effect.promise(() => CONTROL.delete(faultKey));
    });
    let selections = 0;
    const beforeRead = Effect.fnUntraced(function* (key: string) {
      if (
        key === ctx.id.name + "/proof/current" ||
        key.startsWith("verified/")
      ) {
        selections = 0;
        const active = yield* fault;
        if (active === "publish-gateway") yield* publishGateway;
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
        if (active === "publish-on-selection") yield* publishGateway;
        if (active === "replace-on-selection") yield* replaceRules;
      }
    });
    const replaceRules = Effect.gen(function* () {
      const rules = yield* read(rulesKey);
      if (rules === undefined) return;
      yield* Effect.promise(() => CONTROL.put(rulesKey, rules));
      yield* Effect.promise(() => CONTROL.delete(faultKey));
    });
    let armed = false;
    const writerRead = Effect.gen(function* () {
      if ((yield* fault) !== "replace-on-writer") return;
      armed = !armed;
      if (!armed) yield* replaceRules;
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
              Effect.runPromise(beforeRead(key)).then(() => bucket.get(key));
          if (name === "head") return bucket.head.bind(bucket);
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
                if (active === "publish-after-provider") yield* publishGateway;
              }),
            ),
          ),
        read: (scope) =>
          provider.read(scope).pipe(
            Effect.tap(({ target }) =>
              Effect.map(fault, (name) => {
                this.providerReads++;
                disturb(name, target);
              }),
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
