import { Clock, Effect, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { parseRepository, type ImportPreviewInput } from "./github-site.ts";
import { sourceId } from "./import-site.ts";
import { ListedPreview } from "./release.ts";

const id = 1;
export const importRequest = (input: typeof ImportPreviewInput.Type) => ({
  jsonrpc: "2.0",
  id,
  method: "tools/call",
  params: { name: "import_preview", arguments: input },
});
const ImportReply = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.Literal(id),
  result: Schema.Struct({
    content: Schema.optionalKey(Schema.Unknown),
    isError: Schema.optionalKey(Schema.Literal(false)),
    structuredContent: Schema.Struct({
      previews: Schema.Tuple([ListedPreview]),
    }),
  }),
});
export const readImportPreview = Effect.fn("release.readImportPreview")(
  function* (
    data: unknown,
    endpoint: URL,
    input: typeof ImportPreviewInput.Type,
  ) {
    const { result } = yield* Schema.decodeUnknownEffect(ImportReply)(data, {
      onExcessProperty: "error",
    });
    const [receipt] = result.structuredContent.previews;
    const repository = parseRepository(input.repository);
    if (
      !repository ||
      receipt.changeId !== sourceId(repository, receipt.root) ||
      receipt.url !== endpoint.origin + "/p/" + receipt.key + "/" ||
      receipt.root !== (input.root ?? ".") ||
      receipt.expires <= (yield* Clock.currentTimeMillis)
    )
      return yield* PlanError.make({ phase: "import" });
    return result.structuredContent;
  },
);
