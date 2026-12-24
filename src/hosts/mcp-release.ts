import { Effect, Schema, Struct } from "effect";

import {
  Generation,
  Promote,
  type ReleaseCommand,
  State,
} from "../release/index.ts";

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
  arguments: Schema.Struct({ generation: Generation }),
  _meta: Schema.optionalKey(Schema.Unknown),
});
export const ReleaseCall = Schema.Union([promotion, rollback]);
const output = Schema.toJsonSchemaDocument(State, {
  onExcessProperty: "error",
});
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
      "Restore the previous verified production site. Check rollbackEligible in release_handover and supply the reviewed production generation.",
  },
] as const;
const descriptors = tools.map(({ action, call, description }) => {
  const document = Schema.toJsonSchemaDocument(call.fields.arguments, {
    onExcessProperty: "error",
  });
  return {
    action,
    tool: {
      name: call.fields.name.literal,
      description,
      inputSchema: { ...document.schema, $defs: document.definitions },
      outputSchema: { ...output.schema, $defs: output.definitions },
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        openWorldHint: true,
      },
    },
  };
});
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
          "Release refused. Check the current generation, target and eligible actions in release_handover.",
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
          "Release outcome unknown. Check release_handover before taking further action.",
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
