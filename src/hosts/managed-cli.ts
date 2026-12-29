import { lstatSync, realpathSync } from "node:fs";
import { dirname, relative, resolve, sep } from "node:path";

import { Effect, Schema } from "effect";

import {
  type DetectedPlan,
  ManagedCatalog,
  ManagedChoices,
  ManagedRecipe,
  ManagedReportPath,
  PlanError,
  RepositoryPath,
  type Snapshot,
  planManaged,
} from "../preview-plan/index.ts";
import { checkoutRoot, currentHead, readAsset } from "./git.ts";
import { readBoundedFile } from "./preview.ts";
import { readFlatMapping } from "./project-config-file.ts";

const invalid = () => PlanError.make({ phase: "arguments" });
const strict = { onExcessProperty: "error" } as const;
const utf8 = (bytes: Uint8Array) =>
  Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: invalid,
  });

// Permit leading parent references from the working directory. A later
// ".." could cross a symlink and name a different file after normalisation.
function externalFile(root: string, path: string) {
  if (path.endsWith(sep) || path.endsWith(sep + ".")) return;
  let named = false;
  for (const part of path.split(sep)) {
    if (!part || part === ".") continue;
    if (part !== "..") named = true;
    else if (named) return;
  }
  const file = resolve(path);
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1) return;

  // A checkout alias followed by a candidate symlink can resolve outside
  // the checkout. Check each directory in the operator's spelling.
  const checkout = realpathSync(root);
  for (let dir = dirname(file); ; dir = dirname(dir)) {
    const fromRoot = relative(checkout, realpathSync(dir));
    if (fromRoot !== ".." && !fromRoot.startsWith(".." + sep)) return;
    if (dir === dirname(dir)) return file;
  }
}

const json = Schema.fromJsonString(Schema.Unknown);
const catalogFile = Effect.fnUntraced(function* (path: string) {
  const root = yield* checkoutRoot;
  const file = yield* Effect.try({
    try: () => externalFile(root, path),
    catch: invalid,
  });
  if (!file) return yield* invalid();
  const raw = yield* utf8(
    yield* readBoundedFile(file).pipe(Effect.mapError(invalid)),
  );
  const input = yield* Schema.decodeEffect(json)(raw).pipe(
    Effect.mapError(invalid),
  );
  const catalog = yield* Schema.decodeUnknownEffect(ManagedCatalog)(
    input,
    strict,
  ).pipe(Effect.mapError(invalid));
  // Preserve string contents and key order. Round-trip before any schema
  // projection can hide duplicate keys or a lossy numeric conversion.
  const compact = raw.replace(/"(?:[^"\\]|\\.)*"|[ \t\r\n]+/g, (token) =>
    token.startsWith('"') ? token : "",
  );
  const encoded = yield* Schema.encodeEffect(json)(input).pipe(
    Effect.mapError(invalid),
  );
  if (
    encoded !== compact ||
    new Set(catalog.images).size !== catalog.images.length
  )
    return yield* invalid();
  for (const { approved } of [catalog.test, catalog.previewSmoke])
    if (
      new Set(approved.map((check) => check.command)).size !== approved.length
    )
      return yield* invalid();
  return catalog;
});

const command = ManagedCatalog.fields.test.fields.approved.value.fields.command;
const Manifest = Schema.Struct({
  version: Schema.Literal(1),
  root: ManagedChoices.fields.root,
  image: ManagedChoices.fields.image,
  testCommand: Schema.optionalKey(command),
  testReport: Schema.optionalKey(ManagedReportPath),
  previewSmokeCommand: Schema.optionalKey(command),
  previewSmokeReport: Schema.optionalKey(ManagedReportPath),
  healthySeconds: ManagedChoices.fields.healthySeconds,
});
const choices = Effect.fnUntraced(function* (head: Snapshot, path: string) {
  const key = yield* Schema.decodeEffect(RepositoryPath)(
    path.replace(/^\.\//, ""),
  ).pipe(Effect.mapError(invalid));
  const file = head.files.get(key);
  if (!file?.regular || key.split("/").at(-1) !== "laranja.yaml")
    return yield* invalid();
  const bytes = yield* readAsset(file.entryIdentity).pipe(
    Effect.mapError(invalid),
  );
  if (bytes.length > 65536) return yield* invalid();
  const values = yield* readFlatMapping(yield* utf8(bytes), Manifest.fields);
  const {
    root,
    image,
    testCommand,
    testReport,
    previewSmokeCommand,
    previewSmokeReport,
    healthySeconds,
  } = yield* Schema.decodeUnknownEffect(Manifest)(values, strict).pipe(
    Effect.mapError(invalid),
  );
  if (
    (testReport && !testCommand) ||
    (previewSmokeReport && !previewSmokeCommand)
  )
    return yield* invalid();
  return ManagedChoices.make({
    head: head.revision,
    root,
    ...(image && { image }),
    ...(testCommand && {
      test: { command: testCommand, report: testReport ?? null },
    }),
    ...(previewSmokeCommand && {
      previewSmoke: {
        command: previewSmokeCommand,
        report: previewSmokeReport ?? null,
      },
    }),
    ...(healthySeconds && { healthySeconds }),
  });
});

export const managedPlan = Effect.fn("cli.managedPlan")(function* (
  head: Snapshot,
  discovery: typeof DetectedPlan.Type,
  catalog: string,
  manifest?: string,
) {
  const result = yield* planManaged(
    discovery,
    yield* catalogFile(catalog),
    manifest ? yield* choices(head, manifest) : undefined,
  );
  const output = yield* Schema.encodeEffect(
    Schema.fromJsonString(ManagedRecipe),
  )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  if ((yield* currentHead) !== result.head)
    return yield* PlanError.make({ phase: "changed" });
  return output;
});
