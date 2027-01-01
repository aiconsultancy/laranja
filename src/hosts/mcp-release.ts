import { Effect, Schema, Struct } from "effect";

import {
  Promote,
  type ReleaseCommand,
  Rollback,
  State,
} from "../release/index.ts";
import { HistoryQuery, ReleaseHistory } from "./release-history.ts";

type Command = typeof ReleaseCommand.Type;
export type ApplicationRelease = {
  readonly allowed: (action: Command["action"]) => boolean;
  readonly run: (
    command: Command,
  ) => Effect.Effect<
    typeof State.Type | Response,
    Response | Schema.SchemaError
  >;
};

const promotion = Schema.Struct({
  name: Schema.Literal("promote_preview"),
  arguments: Promote.mapFields(Struct.omit(["action"])),
  _meta: Schema.optionalKey(Schema.Unknown),
});
const rollback = Schema.Struct({
  name: Schema.Literal("rollback_release"),
  arguments: Rollback.mapFields(Struct.omit(["action"])),
  _meta: Schema.optionalKey(Schema.Unknown),
});
export const ReleaseCall = Schema.Union([promotion, rollback]);
const jsonSchema = (schema: Schema.Constraint) => {
  const document = Schema.toJsonSchemaDocument(schema, {
    onExcessProperty: "error",
  });
  return { ...document.schema, $defs: document.definitions };
};
const outputSchema = jsonSchema(State);
export const HistoryCall = Schema.Struct({
  name: Schema.Literal("release_history"),
  arguments: Schema.optionalKey(HistoryQuery),
  _meta: Schema.optionalKey(Schema.Unknown),
});
export type ReleaseHistoryReader = (
  query: typeof HistoryQuery.Type,
) => Effect.Effect<typeof ReleaseHistory.Type, Response>;
export const historyTool = {
  name: HistoryCall.fields.name.literal,
  description:
    "Read production releases, newest first, with who switched each one and its verified Change. A null change beside an evidence ID means the evidence could not be read. Pass next as before for older releases. An entry with rollback can be restored by passing its exact generation and to values to rollback_release.",
  inputSchema: jsonSchema(HistoryQuery),
  outputSchema: jsonSchema(ReleaseHistory),
  annotations: { readOnlyHint: true, openWorldHint: false },
};
const tools = [
  {
    action: "promote",
    call: promotion,
    description:
      "Switch the production site to a verified preview. Copy key, evidence, candidateHead and generation from the exact release_handover promotion offer.",
  },
  {
    action: "rollback",
    call: rollback,
    description:
      "Restore a verified production release. Supply the reviewed production generation and, in to, the release to restore from release_history. Without to, restore the previous release when release_handover shows rollbackEligible.",
  },
] as const;
const descriptors = tools.map(({ action, call, description }) => ({
  action,
  tool: {
    name: call.fields.name.literal,
    description,
    inputSchema: jsonSchema(call.fields.arguments),
    outputSchema,
    annotations: {
      readOnlyHint: false,
      destructiveHint: true,
      openWorldHint: true,
    },
  },
}));
export const releaseTools = (release: ApplicationRelease) =>
  descriptors.flatMap(({ action, tool }) =>
    release.allowed(action) ? [tool] : [],
  );

function refusal(status: number) {
  switch (status) {
    case 401:
    case 403:
      return {
        code: -32003,
        message:
          "Access denied. Check your grants and the independent verifier in release_handover.",
      };
    case 409:
      return {
        code: -32009,
        message:
          "Release refused. Check the current generation, target and eligible actions in release_handover and release_history.",
      };
    case 404:
    case 410:
    case 412:
      return {
        code: -32012,
        message:
          "Preview or evidence unavailable. Check release_handover and obtain current verification.",
      };
    default:
      return {
        code: -32603,
        message:
          "Release outcome unknown. Check release_handover and release_history before taking further action.",
      };
  }
}
export const dispatchRelease = Effect.fn("mcp.release")(function* (
  op: typeof ReleaseCall.Type,
  release?: ApplicationRelease,
) {
  const command: Command =
    op.name === "promote_preview"
      ? { ...op.arguments, action: "promote" }
      : { ...op.arguments, action: "rollback" };
  if (!release?.allowed(command.action))
    return yield* Effect.fail(refusal(403));
  const result = yield* release
    .run(command)
    .pipe(
      Effect.mapError((cause) =>
        refusal(cause instanceof Response ? cause.status : 503),
      ),
    );
  if (result instanceof Response)
    return yield* Effect.fail(refusal(result.status));
  return yield* Schema.encodeEffect(State)(result).pipe(
    Effect.mapError(() => refusal(503)),
  );
});
