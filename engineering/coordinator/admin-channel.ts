import { Effect, Schema } from "effect";

import { State } from "../../src/release/index.ts";
import { type Bindings, type Operation, relay } from "./operator-channel.ts";

const Receipt = Schema.Struct({
  epoch: Schema.Int.check(Schema.isGreaterThan(0)),
  writer: Schema.Literals(["pilot", "paused", "coordinator"]),
  pointer: State,
});

// This separate, temporary Worker can only relay one configured order from a
// non-browser caller. The coordinator authenticates the nominated operator and
// checks the order against its current control record.
const handover: Operation = {
  path: "/p/coordinator-admin",
  target: "/_handover",
  decode: Schema.decodeEffect(Schema.fromJsonString(Receipt), {
    onExcessProperty: "error",
  }),
};

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(relay(request, env, handover));
  },
};
