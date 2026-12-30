import { Effect, Option, Schema } from "effect";

import { ImportStatus } from "./handover-order.ts";
import { type Bindings, type Operation, relay } from "./operator-channel.ts";

const read = Schema.decodeUnknownOption(Schema.fromJsonString(ImportStatus), {
  onExcessProperty: "error",
});

// This separate, temporary Worker can only ask whether the configured order's
// uncertain Import was staged. It cannot reach the handover, and anything but
// an exact answer stays inconclusive.
const importStatus: Operation = {
  path: "/p/coordinator-import-status",
  target: "/_import-status",
  inspect(body, _scope, order, status) {
    if (status !== 200) return;
    const answer = read(body);
    if (Option.isSome(answer) && answer.value.order === order)
      return answer.value;
    return undefined;
  },
};

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(relay(request, env, importStatus));
  },
};
