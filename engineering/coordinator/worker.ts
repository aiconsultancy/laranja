import type {
  DurableObjectState,
  SyncKvStorage,
} from "@cloudflare/workers-types";
import { DateTime, Effect, Option, Schema, type SchemaAST } from "effect";

import { State } from "../../src/release/index.ts";
import { Change, Environment, Generation, Scope } from "./environment.ts";
import { snapshot } from "./snapshot.ts";

// Private workerd rehearsal only. The harness supplies trusted facts from the
// existing histories. Do not export a public fetch handler or bind this in the gateway.
const Message = Schema.TaggedUnion({
  Seed: { scope: Scope, pointer: State },
  Decide: { input: Change },
});
const model = Environment.definition.state;
const Receipt = Schema.Struct({
  result: Change.reply.fields.result,
  generation: Generation,
  operation: Change.fields.operation,
});
const JournalEntry = Schema.Struct({
  input: Change,
  receipt: Receipt,
});
const strict = { onExcessProperty: "error" } satisfies SchemaAST.ParseOptions;
const samePointer = Schema.toEquivalence(State);
const sameCommand = Schema.toEquivalence(Change);
const failure = (status: number) => new Response(null, { status });

function seed(
  kv: SyncKvStorage,
  scope: typeof Scope.Type,
  pointer: typeof State.Type,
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
    return samePointer(saved, pointer) ? new Response(null) : failure(409);
  }
  if (kv.get("state") !== undefined) return failure(500);
  const initial = Schema.decodeOption(model)(snapshot(scope, pointer), strict);
  if (Option.isNone(initial)) return failure(400);
  kv.put("original", pointer);
  kv.put("state", initial.value);
  return new Response(null, { status: 201 });
}

function decide(kv: SyncKvStorage, state: typeof model.Type, input: Change) {
  // Admission and rollback compete for one operation ID. Later phases each
  // have one accepted decision. A refusal never consumes an acceptance slot.
  const tag = input.action._tag;
  const phase = tag === "Request" || tag === "Rollback" ? "admit" : tag;
  const key = phase + ":" + input.operation;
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
  const outcome = Environment.predict(state, input, {
    now: DateTime.makeUnsafe(0),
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
  const record = Schema.encodeOption(JournalEntry)({ input, receipt });
  if (Option.isNone(record)) return failure(500);
  kv.put(key, record.value);
  kv.put("state", outcome.state);
  return Response.json(receipt);
}

function handle(
  kv: SyncKvStorage,
  name: string | undefined,
  message?: typeof Message.Type,
) {
  if (!name) return failure(403);
  if (message?._tag === "Seed") {
    if (message.scope !== name) return failure(403);
    return seed(kv, message.scope, message.pointer);
  }
  const state = kv.get("state");
  if (state === undefined) return failure(409);
  if (!Schema.is(model)(state) || state.staticScope !== name)
    return failure(500);
  if (!message) return Response.json(state);
  if (message.input.scope !== name) return failure(403);
  return decide(kv, state, message.input);
}

export class EnvironmentHost {
  readonly ctx: DurableObjectState;
  constructor(ctx: DurableObjectState) {
    this.ctx = ctx;
  }
  fetch(request: Request) {
    const { storage, id } = this.ctx;
    if (request.method === "GET") return handle(storage.kv, id.name);
    if (request.method !== "POST") return failure(405);
    // Finish asynchronous decoding before the atomic read / decide / commit.
    return Effect.runPromise(
      Effect.tryPromise({
        try: () => request.text(),
        catch: () => "unreadable",
      }).pipe(
        Effect.flatMap(
          Schema.decodeEffect(Schema.fromJsonString(Message), strict),
        ),
        Effect.match({
          onFailure: () => failure(400),
          onSuccess: (message) =>
            storage.transactionSync(() => handle(storage.kv, id.name, message)),
        }),
      ),
    );
  }
}
