import { Effect, Schema } from "effect";

import { type Bindings, type Operation, relay } from "./operator-channel.ts";

const ImportStatus = Schema.Struct({ staged: Schema.Boolean });

// This separate, temporary Worker can only ask whether the configured order's
// uncertain Import was staged. It cannot reach the handover, and anything but
// an exact answer stays inconclusive.
const importStatus: Operation = {
  path: "/p/coordinator-import-status",
  target: "/_import-status",
  decode: Schema.decodeEffect(Schema.fromJsonString(ImportStatus), {
    onExcessProperty: "error",
  }),
};

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(relay(request, env, importStatus));
  },
};
