import type {
  D1Database,
  R2Bucket,
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import {
  Clock,
  DateTime,
  Effect,
  Option,
  Schema,
  type SchemaAST,
} from "effect";

import { State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { advance, matchesDesired, matchesManifest } from "./desired.ts";
import {
  Change,
  Environment,
  inFlight,
  type InFlight,
  Scope,
} from "./environment.ts";
import {
  append,
  type Authority,
  commandKey,
  JournalEntry,
  Receipt,
  reconcileKey,
  records,
} from "./journal.ts";
import { rebuild, readHistory } from "./projection.ts";
import type { Provider } from "./provider.ts";
import { snapshot } from "./snapshot.ts";

// Private workerd rehearsal only. The harness supplies trusted facts from the
// existing histories. Do not export a public fetch handler or bind this in the gateway.
export interface Bindings {
  STORE: R2Bucket;
  INDEX: D1Database;
  PROVIDER: Provider;
}
const Message = Schema.TaggedUnion({
  Deliver: {
    target: Target,
    stop: Schema.optionalKey(
      Schema.Literals(["manifest", "pointer", "provider"]),
    ),
  },
  Provider: {},
  History: {},
  Rebuild: {},
  Seed: {
    scope: Scope,
    pointer: State,
    dispatch: Schema.optionalKey(Schema.Literal("promotion")),
  },
  Decide: { input: Change },
});
const model = Environment.definition.state;
const sameTarget = Schema.toEquivalence(Schema.NullOr(Target));
const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const readPending = Schema.decodeUnknownOption(Target, strict);
const samePointer = Schema.toEquivalence(State);
const sameCommand = Schema.toEquivalence(Change);
const failure = (status: number) => new Response(null, { status });

export function seed(
  kv: { get(key: string): unknown; put(key: string, value: unknown): void },
  scope: typeof Scope.Type,
  pointer: typeof State.Type,
  dispatch: boolean,
) {
  const saved = kv.get("original");
  if (saved !== undefined) {
    const current = kv.get("state");
    if (
      !Schema.is(State)(saved) ||
      !Schema.is(model)(current) ||
      current.staticScope !== scope
    )
      return failure(500);
    return samePointer(saved, pointer) && kv.get("dispatch") === dispatch
      ? new Response(null)
      : failure(409);
  }
  if (kv.get("state") !== undefined) return failure(500);
  const initial = Schema.decodeOption(model)(snapshot(scope, pointer), strict);
  if (Option.isNone(initial)) return failure(400);
  kv.put("original", pointer);
  kv.put("count", 0);
  kv.put("dispatch", dispatch);
  kv.put("applied", null);
  kv.put("state", initial.value);
  return new Response(null, { status: 201 });
}

export function decide(
  kv: SyncKvStorage,
  state: typeof model.Type,
  input: Change,
  authority?: typeof Authority.Type,
  now = 0,
) {
  // Admission and rollback compete for one operation ID. Later phases each
  // have one accepted decision. A refusal never consumes an acceptance slot.
  const key = commandKey(input);
  const saved = kv.get(key);
  if (saved !== undefined) {
    const record = Schema.decodeUnknownOption(JournalEntry)(saved, strict);
    if (
      Option.isNone(record) ||
      record.value.receipt.operation !== input.operation
    )
      return failure(500);
    return sameCommand(record.value.input, input)
      ? Response.json(record.value.receipt)
      : failure(409);
  }
  const dispatch = kv.get("dispatch");
  if (typeof dispatch !== "boolean") return failure(500);
  // Never dispatch an operator recovery from the unsigned rehearsal host.
  if (dispatch && input.action._tag === "Rollback" && !authority)
    return failure(409);
  const outcome = Environment.predict(state, input, {
    now: DateTime.makeUnsafe(now),
    commandId: key,
  });
  if (outcome._tag === "Rejected")
    return Response.json({ reason: outcome.rejection.reason });
  if (outcome._tag !== "Accepted") return failure(500);
  const reply = Environment.definition.reply?.Change(
    outcome.state,
    outcome.events,
  );
  if (!reply) return failure(500);
  const receipt = Receipt.make({
    result: reply.result,
    generation: outcome.state.generation,
    operation: input.operation,
  });
  if (!append(kv, input, receipt, authority)) return failure(500);
  kv.put("state", outcome.state);
  return Response.json(receipt);
}

export function execution(state: InFlight) {
  const { scope, operation, generation, plan } = state;
  return Target.make({ scope, operation, generation, plan });
}

export const confirmed = Effect.fnUntraced(function* (
  bindings: Bindings,
  target: typeof Target.Type,
) {
  if (!(yield* matchesDesired(bindings.STORE, target))) return false;
  const current = yield* bindings.PROVIDER.read(target.scope);
  return current.target !== null && sameTarget(current.target, target);
});

// Inspect the records needed by each write after archive proof, inside the
// caller's final writer and authority checks.
type Admission = (
  inspect: Effect.Effect<void, Response>,
) => Effect.Effect<void, Response>;

export const deliver = Effect.fnUntraced(function* (
  storage: DurableObjectState["storage"],
  bindings: Bindings,
  state: typeof model.Type,
  message: typeof Message.cases.Deliver.Type,
  checks: {
    readonly beforeWrite: Admission;
    readonly beforeAcknowledge?: Admission;
    // Inside the transaction, validate durable facts first, then return
    // the exact authorised clock sample or refuse without clearing pending.
    readonly acknowledgementTime?: () => number | Response | undefined;
  },
) {
  const { kv } = storage;
  if (kv.get("dispatch") !== true || !inFlight(state)) return failure(409);
  const target = execution(state);
  if (!sameTarget(target, message.target)) return failure(409);
  const requireMatch = (check: ReturnType<typeof matchesDesired>) =>
    check.pipe(
      Effect.mapError(() => failure(503)),
      Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(failure(409)))),
    );
  const desiredTarget = requireMatch(matchesDesired(bindings.STORE, target));
  const previous = kv.get("applied");
  if (previous !== null && !Schema.is(Target)(previous)) return failure(500);
  const pending = kv.get("pending");
  const dispatched = (record: unknown) =>
    Option.exists(readPending(record), (intent) => sameTarget(intent, target));
  const applied = previous !== null && sameTarget(previous, target);
  const reconciled = () => kv.get(reconcileKey(target)) !== undefined;
  if (!applied && reconciled()) return failure(409);
  if (pending !== undefined || applied) {
    // Once a switch may have escaped, reconciliation must never re-create
    // missing or superseded desired state to make it agree with the journal.
    if (pending !== undefined && (applied || !dispatched(pending)))
      return failure(500);
    if (applied)
      return (yield* confirmed(bindings, target))
        ? Response.json(target)
        : failure(409);
    if (!(yield* matchesDesired(bindings.STORE, target))) return failure(409);
  } else {
    const beforeAdvance = Effect.gen(function* () {
      // Preserve the original desired evidence on an unexplained switch.
      // No pending record means the provider must still serve our predecessor.
      const current = yield* bindings.PROVIDER.read(target.scope).pipe(
        Effect.mapError(() => failure(503)),
      );
      if (!sameTarget(current.target, previous))
        return yield* Effect.fail(failure(409));
      if (state._tag === "recovering") {
        if (!previous) return yield* Effect.fail(failure(409));
        yield* requireMatch(matchesDesired(bindings.STORE, previous));
      }
    });
    const desired = yield* advance(
      bindings.STORE,
      previous,
      target,
      message.stop === "manifest",
      checks.beforeWrite(beforeAdvance),
      checks.beforeWrite(
        Effect.andThen(
          beforeAdvance,
          requireMatch(matchesManifest(bindings.STORE, target)),
        ),
      ),
    );
    if (desired === "conflict") return failure(409);
    if (desired === "interrupted") return failure(503);
    if (message.stop === "pointer") return failure(503);
  }
  const provider = yield* bindings.PROVIDER.apply(
    previous,
    target,
    Effect.gen(function* () {
      yield* checks.beforeWrite(desiredTarget);
      // Only mark a dispatch uncertain once the provider write is next.
      // A failure checking grants after advancing desired can be resumed.
      if (pending === undefined) kv.put("pending", target);
    }),
  );
  if (provider === "conflict") return failure(409);
  if (message.stop === "provider") return failure(503);
  if (checks.beforeAcknowledge) yield* checks.beforeAcknowledge(desiredTarget);
  const clock = yield* Clock.Clock;
  return storage.transactionSync(() => {
    // An already matching provider can skip the dispatch hook entirely.
    // Only the exact durable intent permits a new acknowledgement.
    if (!dispatched(kv.get("pending")) || reconciled()) return failure(409);
    const appliedAt = checks.acknowledgementTime
      ? checks.acknowledgementTime()
      : clock.currentTimeMillisUnsafe();
    if (appliedAt instanceof Response) return appliedAt;
    if (appliedAt === undefined) return failure(403);
    kv.put("appliedAt", appliedAt);
    kv.put("applied", target);
    kv.delete("pending");
    return Response.json(target);
  });
});

const handle = Effect.fnUntraced(function* (
  ctx: DurableObjectState,
  bindings: Bindings,
  message: typeof Message.Type,
) {
  const { storage, id } = ctx;
  const { kv } = storage;
  if (message._tag === "Seed") {
    if (message.scope !== id.name) return failure(403);
    return storage.transactionSync(() =>
      seed(
        kv,
        message.scope,
        message.pointer,
        message.dispatch === "promotion",
      ),
    );
  }
  const state = kv.get("state");
  if (state === undefined) return failure(409);
  if (
    !Schema.is(model)(state) ||
    !state.staticScope ||
    state.staticScope !== id.name
  )
    return failure(500);
  const scope = state.staticScope;
  switch (message._tag) {
    case "Decide":
      if (message.input.scope !== scope) return failure(403);
      // Historical replies never trigger external work. A new observation
      // requires both the durable acknowledgement and current read-back.
      if (
        message.input.action._tag === "Observe" &&
        inFlight(state) &&
        kv.get("dispatch") === true &&
        kv.get(commandKey(message.input)) === undefined
      ) {
        const applied = kv.get("applied");
        if (
          !Schema.is(Target)(applied) ||
          !sameTarget(applied, execution(state)) ||
          !(yield* confirmed(bindings, applied))
        )
          return failure(409);
      }
      return storage.transactionSync(() => decide(kv, state, message.input));
    case "Deliver":
      return yield* deliver(storage, bindings, state, message, {
        beforeWrite: (inspect) => inspect,
      });
    case "Provider":
      return Response.json(yield* bindings.PROVIDER.read(scope));
    case "History":
      return Response.json(yield* readHistory(bindings.INDEX, scope));
    case "Rebuild": {
      const rows = records(kv, scope);
      if (rows === "oversized") return failure(413);
      return rows
        ? Response.json(yield* rebuild(bindings.INDEX, scope, rows))
        : failure(500);
    }
  }
});

export class EnvironmentHost {
  readonly ctx: DurableObjectState;
  readonly bindings: Bindings;
  constructor(ctx: DurableObjectState, bindings: Bindings) {
    this.ctx = ctx;
    this.bindings = bindings;
  }
  fetch(request: Request) {
    const { storage, id } = this.ctx;
    if (request.method === "GET") {
      const state = storage.kv.get("state");
      if (state === undefined) return failure(409);
      if (!Schema.is(model)(state) || !id.name || state.staticScope !== id.name)
        return failure(500);
      return Response.json(state);
    }
    if (request.method !== "POST") return failure(405);
    // The local rehearsal serialises short external steps with commands for
    // this object only. Never hold a SQLite transaction over external I/O.
    return this.ctx.blockConcurrencyWhile(() =>
      Effect.runPromise(
        Effect.tryPromise({
          try: () => request.text(),
          catch: () => "unreadable",
        }).pipe(
          Effect.flatMap(
            Schema.decodeEffect(Schema.fromJsonString(Message), strict),
          ),
          Effect.matchEffect({
            onFailure: () => Effect.succeed(failure(400)),
            onSuccess: (message) =>
              handle(this.ctx, this.bindings, message).pipe(
                Effect.catch((error) =>
                  Effect.succeed(
                    error instanceof Response ? error : failure(503),
                  ),
                ),
              ),
          }),
        ),
      ),
    );
  }
}
