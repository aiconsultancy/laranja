import type {
  DurableObjectNamespace,
  DurableObjectState,
  RequestInit as WorkerRequestInit,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { Effect, Option, Schema, type SchemaAST } from "effect";

import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import { ProviderUnavailable, type Provider } from "./provider.ts";

const OptionalTarget = Schema.NullOr(Target);
const Switch = Schema.Struct({ previous: OptionalTarget, target: Target });
const SwitchJson = Schema.fromJsonString(Switch);
const ProviderState = Schema.Struct({
  target: OptionalTarget,
  switches: Schema.Natural,
  attempts: Schema.Natural,
});
const ProviderStateJson = Schema.fromJsonString(ProviderState);
const empty = ProviderState.make({ target: null, switches: 0, attempts: 0 });
const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const sameTarget = Schema.toEquivalence(OptionalTarget);
const sameSwitch = Schema.toEquivalence(Switch);
const failure = (status: number) => new Response(null, { status });
const providerUrl = "https://provider.test/";

function providerState(kv: SyncKvStorage, scope: typeof Scope.Type) {
  const saved = kv.get("state");
  if (saved === undefined) return empty;
  const decoded = Schema.decodeUnknownOption(ProviderState)(saved, strict);
  if (Option.isNone(decoded)) return undefined;
  const { target } = decoded.value;
  return target === null || target.scope === scope ? decoded.value : undefined;
}

function switchTarget(
  kv: SyncKvStorage,
  scope: typeof Scope.Type,
  command: typeof Switch.Type,
) {
  const { previous, target } = command;
  if (target.scope !== scope || (previous !== null && previous.scope !== scope))
    return failure(403);
  const current = providerState(kv, scope);
  if (!current) return failure(500);
  const attempted = { ...current, attempts: current.attempts + 1 };
  kv.put("state", attempted);

  const receiptKey = "switch:" + target.operation;
  const receipt = kv.get(receiptKey);
  if (receipt !== undefined) {
    const saved = Schema.decodeUnknownOption(Switch)(receipt, strict);
    if (Option.isNone(saved)) return failure(500);
    return sameSwitch(saved.value, command) &&
      sameTarget(current.target, target)
      ? new Response(null)
      : failure(409);
  }
  if (
    !sameTarget(current.target, previous) ||
    (previous !== null && target.generation <= previous.generation)
  )
    return failure(409);

  kv.put("state", { ...attempted, target, switches: current.switches + 1 });
  kv.put(receiptKey, command);
  return new Response(null);
}

// Separate SQLite state for the synthetic provider in the private rehearsal.
export class TrialProvider {
  readonly ctx: DurableObjectState;
  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }
  fetch(request: Request) {
    const { storage, id } = this.ctx;
    const scope = Schema.decodeUnknownOption(Scope)(id.name);
    if (Option.isNone(scope)) return failure(403);
    if (request.method === "GET") {
      const state = providerState(storage.kv, scope.value);
      return state ? Response.json(state) : failure(500);
    }
    if (request.method !== "POST") return failure(405);
    return Effect.runPromise(
      Effect.tryPromise({
        try: () => request.text(),
        catch: () => "unreadable",
      }).pipe(
        Effect.flatMap(Schema.decodeEffect(SwitchJson, strict)),
        Effect.match({
          onFailure: () => failure(400),
          onSuccess: (command) =>
            storage.transactionSync(() =>
              switchTarget(storage.kv, scope.value, command),
            ),
        }),
      ),
    );
  }
}

function providerRequest(
  namespace: DurableObjectNamespace,
  scope: typeof Scope.Type,
  phase: ProviderUnavailable["phase"],
  init?: WorkerRequestInit,
) {
  return Effect.tryPromise({
    // An interrupted caller stops waiting. The provider may still commit.
    try: () =>
      namespace.get(namespace.idFromName(scope)).fetch(providerUrl, init),
    catch: (cause) => ProviderUnavailable.make({ phase, cause }),
  });
}

export const readProvider = Effect.fn("trialProvider.read")(function* (
  namespace: DurableObjectNamespace,
  scope: typeof Scope.Type,
) {
  const phase = "read";
  const response = yield* providerRequest(namespace, scope, phase);
  if (response.status !== 200)
    return yield* ProviderUnavailable.make({ phase, cause: response.status });
  const state = yield* Effect.tryPromise({
    try: () => response.text(),
    catch: (cause) => ProviderUnavailable.make({ phase, cause }),
  }).pipe(
    Effect.flatMap((body) =>
      Schema.decodeEffect(ProviderStateJson)(body, strict).pipe(
        Effect.mapError((cause) => ProviderUnavailable.make({ phase, cause })),
      ),
    ),
  );
  if (state.target !== null && state.target.scope !== scope)
    return yield* ProviderUnavailable.make({
      phase,
      cause: "Provider returned a different scope",
    });
  return state;
});

export const applyProvider = Effect.fn("trialProvider.apply")(function* (
  namespace: DurableObjectNamespace,
  previous: typeof Target.Type | null,
  target: typeof Target.Type,
  beforeWrite: Effect.Effect<void, Response>,
): Effect.fn.Return<"applied" | "conflict", ProviderUnavailable | Response> {
  if (
    previous !== null &&
    (previous.scope !== target.scope ||
      target.generation <= previous.generation)
  )
    return "conflict";
  const current = yield* readProvider(namespace, target.scope);
  if (sameTarget(current.target, target)) return "applied";
  if (!sameTarget(current.target, previous)) return "conflict";

  const phase = "switch";
  const body = yield* Schema.encodeEffect(SwitchJson)({
    previous,
    target,
  }).pipe(
    Effect.mapError((cause) => ProviderUnavailable.make({ phase, cause })),
  );
  yield* beforeWrite;
  const response = yield* providerRequest(namespace, target.scope, phase, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body,
  });
  if (response.status === 200) return "applied";
  if (response.status === 409) return "conflict";
  return yield* ProviderUnavailable.make({ phase, cause: response.status });
});

export const trialProvider = (namespace: DurableObjectNamespace): Provider => ({
  read: (scope) => readProvider(namespace, scope),
  apply: (previous, target, beforeWrite) =>
    applyProvider(namespace, previous, target, beforeWrite),
});
