import { Effect, Schema } from "effect";

import { ApprovalReceipt } from "./handover-order.ts";
import { type Bindings, type Operation, relay } from "./operator-channel.ts";

// This separate, temporary Worker can only relay the named approver's decision
// on one configured order. It cannot execute that order. After an unknown
// outcome the same approver can repeat the same approval.
const approval: Operation = {
  path: "/p/coordinator-approval",
  target: "/_handover-approval",
  decode: Schema.decodeEffect(Schema.fromJsonString(ApprovalReceipt), {
    onExcessProperty: "error",
  }),
};

export default {
  fetch(request: Request, env: Bindings) {
    return Effect.runPromise(relay(request, env, approval));
  },
};
