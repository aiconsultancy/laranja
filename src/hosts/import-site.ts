import { createHash } from "node:crypto";

import { Effect, Schema } from "effect";

import { Proposal, ServiceRoot } from "../preview-plan/index.ts";
import { importError } from "./dashboard.ts";
import {
  MAX_ROOT_LENGTH,
  parseRepository,
  type fetchSite,
  type GithubRepository,
} from "./github-site.ts";
import { Receipt, Report } from "./release.ts";

export const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
export const bundleDigest = (html: Uint8Array, css: Uint8Array | null) =>
  Receipt.fields.artifactDigest.make(
    hash(
      "index.html " +
        hash(html) +
        "\n" +
        (css ? "styles.css " + hash(css) + "\n" : ""),
    ),
  );

// The bounded receipts API stays unchanged. Bind provenance to every receipt
// field, since an ordinary publisher can supply their own report metadata.
export const sourcePath = Effect.fn("import.sourcePath")(function* (
  receipt: typeof Receipt.Type,
) {
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Receipt))(
    receipt,
  );
  return "automatic/imports/" + hash(encoded);
});

export const sourceId = (
  repository: typeof GithubRepository.Type,
  root: typeof ServiceRoot.Type,
) =>
  Proposal.fields.changeId.make(
    "github-" + hash(repository + "\0" + root).slice(0, 24),
  );

export const prepareSite = Effect.fn("import.prepare")(function* (
  params: URLSearchParams,
  source: typeof fetchSite,
) {
  const repository = parseRepository(params.get("repository") ?? "");
  const root = params.get("root") || ".";
  if (
    params.size !== 2 ||
    !params.has("root") ||
    !repository ||
    root.length > MAX_ROOT_LENGTH ||
    !Schema.is(ServiceRoot)(root) ||
    root.includes("\uFFFD")
  )
    return yield* Effect.fail(
      importError(
        400,
        "Enter a public GitHub repository and a relative folder, or use . for the repository root.",
      ),
    );
  const snapshot = yield* source(repository, root).pipe(
    Effect.mapError((e) => importError(422, e.message)),
  );
  const proposal = yield* Schema.decodeEffect(Proposal)({
    changeId: sourceId(repository, root),
    version: 1,
    owner: repository,
    intent: "Preview the default branch of " + repository,
    outcome: "Review the static site at " + root,
    constraints: ["No build or production changes"],
    examples: ["Open the private preview"],
    evidence: ["Check the Git revision and artefact digest"],
  });
  const encoded = yield* Schema.encodeEffect(Schema.fromJsonString(Proposal))(
    proposal,
  );
  const report = Report.make({
    changeId: proposal.changeId,
    version: proposal.version,
    proposalDigest: Report.fields.proposalDigest.make(hash(encoded)),
    head: snapshot.head,
    root,
  });
  return { repository, report, html: snapshot.html, css: snapshot.css };
});
