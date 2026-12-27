import { Effect, Option, Schema } from "effect";

import { Version } from "./gateway-version.ts";
import {
  approval,
  current,
  Deployment,
  observedSwitch,
  type Update,
} from "./platform-receipts.ts";

export const SwitchReceipt = Schema.Struct({
  approval,
  deployment: Deployment.fields.id,
  version: Version,
  action: Schema.Literals(["promoted", "rolled-back"]),
});
const history = Schema.Struct({
  deployments: Schema.NonEmptyArray(Schema.Unknown),
});
const annotation = Schema.Struct({
  annotations: Schema.Struct({ "workers/message": Schema.String }),
});
const messageOf = (entry: unknown) =>
  Option.getOrUndefined(
    Schema.decodeUnknownOption(annotation)(entry).pipe(
      Option.map(({ annotations }) => annotations["workers/message"]),
    ),
  );
const deploymentOf = (entry: unknown) =>
  Option.getOrUndefined(Schema.decodeUnknownOption(Deployment)(entry));

export const deploymentHistory = Effect.fn("update.deploymentHistory")(
  function* (result: unknown) {
    const {
      deployments: [head, parent, predecessor],
    } = yield* Schema.decodeUnknownEffect(history)(result);
    return {
      active: yield* Schema.decodeUnknownEffect(Deployment)(head),
      message: messageOf(head),
      parent: deploymentOf(parent),
      parentMessage: messageOf(parent),
      predecessor: deploymentOf(predecessor),
    };
  },
);

export const promotionMessage = (digest: typeof approval.Type) =>
  "Laranja promote " + digest;
export const rollbackMessage = (digest: typeof approval.Type) =>
  "Laranja rollback " + digest;

export function checkSwitch(
  live: Deployment,
  previous: Deployment,
  next: typeof Version.Type,
  rollback: Deployment["id"] | undefined,
) {
  if (next === current(previous)) return false;
  return rollback === undefined
    ? live.id === previous.id && current(live) === current(previous)
    : live.id === rollback && current(live) === next;
}

export function reconciledRollback(
  history: Effect.Success<ReturnType<typeof deploymentHistory>>,
  { previous, next }: Pick<Update, "previous" | "next">,
  digest: typeof approval.Type,
  promotion: Deployment["id"],
) {
  const { active, parent, parentMessage, predecessor } = history;
  const destination = current(previous);
  if (
    !parent ||
    active.id === previous.id ||
    !checkSwitch(parent, previous, next, promotion)
  )
    return undefined;
  const promoted = {
    active: parent,
    parent: predecessor,
    message: parentMessage,
  };
  return observedSwitch(promoted, previous, next, promotionMessage(digest)) &&
    observedSwitch(history, parent, destination, rollbackMessage(digest))
    ? active.id
    : undefined;
}
