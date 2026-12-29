import { Effect, Option, Schema, Stream } from "effect";

import { ProductionEnvironment } from "../../src/hosts/environment-scope.ts";
import { State } from "../../src/release/index.ts";
import { Epoch, OrderDigest } from "./handover-order.ts";
import { type Bindings, type Operation, relay } from "./operator-channel.ts";

// This isolated relay accepts only the projected readback. It never imports
// the execution host, resolves an order, or interprets a stamp as permission.
const stamp = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}:(?:0|[1-9][0-9]{0,15})$/u),
);
const reopening = Schema.TaggedUnion({
  NoRecord: {},
  Confirmed: { stamp },
  Unconfirmed: {
    fence: Schema.NonEmptyString,
    stamps: Schema.NonEmptyArray(stamp),
  },
});
const warning = Schema.optionalKey(Schema.Literal("unverified"));
const scope = ProductionEnvironment;
const read = Schema.decodeOption(
  Schema.fromJsonString(
    Schema.Struct({
      order: OrderDigest,
      approvedAt: Schema.Natural,
      receipt: Schema.Struct({
        instruction: Schema.Struct({
          _tag: Schema.Literals(["Pause", "Activate", "Restore"]),
          scope,
          epoch: Epoch,
        }),
        fence: Schema.Struct({
          scope,
          epoch: Epoch,
          phase: Schema.Literals(["paused", "active", "restored"]),
          pointer: State,
        }),
      }),
      reopening: Schema.optionalKey(reopening),
      importExecution: warning,
      reopeningEvidence: warning,
    }),
  ),
  { onExcessProperty: "error" },
);
const transitions = {
  Pause: { phase: "paused", from: [1] },
  Activate: { phase: "active", from: [2] },
  Restore: { phase: "restored", from: [2, 3] },
};
const receipt: Operation = {
  path: "/p/coordinator-receipt",
  target: "/_handover-receipt",
  inspect(body, expected, order, status) {
    const decoded = read(body);
    if (Option.isNone(decoded)) return;
    const value = decoded.value;
    const { instruction, fence } = value.receipt;
    const uncertain = Boolean(value.importExecution || value.reopeningEvidence);
    const showReopening =
      instruction._tag === "Restore" && !value.reopeningEvidence;
    if (
      value.order !== order ||
      instruction.scope !== expected ||
      fence.scope !== expected ||
      !transitions[instruction._tag].from.includes(instruction.epoch) ||
      instruction.epoch + 1 !== fence.epoch ||
      transitions[instruction._tag].phase !== fence.phase ||
      (status === 409) !== uncertain ||
      (value.reopening !== undefined) !== showReopening
    )
      return;
    if (
      value.reopening?._tag === "Unconfirmed" &&
      new Set(value.reopening.stamps).size !== value.reopening.stamps.length
    )
      return;
    return value;
  },
};

// Do not let a forged zero length turn a body into an empty request.
// A Workerd POST may expose an empty stream even with a zero length.
const inspect = Effect.fnUntraced(function* (request: Request, env: Bindings) {
  const { body } = request;
  if (body && request.headers.get("Content-Length") === "0") {
    const empty = yield* Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => false,
    }).pipe(
      Stream.filter((chunk) => chunk.byteLength > 0),
      Stream.runHead,
      Effect.map(Option.isNone),
      Effect.timeout("1 second"),
      Effect.orElseSucceed(() => false),
    );
    if (!empty)
      return new Response(null, {
        status: 400,
        headers: { "Cache-Control": "no-store" },
      });
  }
  return yield* relay(request, env, receipt);
});

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(inspect(request, env));
  },
};
