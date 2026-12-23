import { createHash } from "node:crypto";

import { Effect, Schema } from "effect";

import { Proposal, ServiceRoot } from "../preview-plan/index.ts";
import {
  githubRootParts,
  MAX_ROOT_LENGTH,
  parseRepository,
  type fetchSite,
  type GithubRepository,
  type ImportPreviewInput,
  type SiteError,
} from "./github-site.ts";
import { ImportFailure } from "./import-failure.ts";
import { Receipt, Report } from "./release.ts";

export class ImportProblem extends Schema.TaggedError<ImportProblem>()(
  "ImportProblem",
  {
    status: Schema.Literals([400, 422]),
    message: Schema.String,
    reason: Schema.optionalKey(ImportFailure),
  },
) {}

export const invalidImport = () =>
  ImportProblem.make({
    status: 400,
    message:
      "Enter a public GitHub repository and a relative folder, or use . for the repository root.",
  });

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

const importSourceProblem = (problem: SiteError) =>
  ImportProblem.make({
    status: 422,
    message: problem.message,
    ...(problem.reason === undefined ? {} : { reason: problem.reason }),
  });

const importProposal = Effect.fn("import.proposal")(function* (
  input: typeof ImportPreviewInput.Type,
) {
  const repository = parseRepository(input.repository);
  const root = input.root || ".";
  if (
    !repository ||
    root.length > MAX_ROOT_LENGTH ||
    !Schema.is(ServiceRoot)(root) ||
    /[\uFFFD\p{Cs}]/u.test(root)
  )
    return yield* invalidImport();
  yield* githubRootParts(root).pipe(Effect.mapError(importSourceProblem));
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
  return { repository, root, proposal, encoded };
});

export const encodeImportProposal = (input: typeof ImportPreviewInput.Type) =>
  importProposal(input).pipe(Effect.map(({ encoded }) => encoded));

export const prepareSite = Effect.fn("import.prepare")(function* (
  input: typeof ImportPreviewInput.Type,
  source: typeof fetchSite,
) {
  const { repository, root, proposal, encoded } = yield* importProposal(input);
  const snapshot = yield* source(repository, root).pipe(
    Effect.mapError(importSourceProblem),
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
