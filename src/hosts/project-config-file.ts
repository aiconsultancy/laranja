import { Effect, Schema } from "effect";

import { ChangeScope, PlanError } from "../preview-plan/index.ts";
import {
  ConfigPlanInput,
  type ConfigPlan,
  type ProjectConfig,
} from "./project-config.ts";

// A flat YAML profile for advisory preferences only. Reuse the gateway's
// scalar checks. No executable tags, implicit conversions or merge keys.
export const PreferencesFile = Schema.Struct({
  version: Schema.Literal(1),
  ...ChangeScope.fields,
  ...ConfigPlanInput.fields,
});
const invalid = () => PlanError.make({ phase: "arguments" });
const conflict = () => PlanError.make({ phase: "conflict" });
const scalar = Schema.fromJsonString(Schema.Union([Schema.String, Schema.Int]));
const line = /^([a-zA-Z]+): +("(?:[^"\\]|\\.)*"|0|[1-9][0-9]*) *$/;

export const readFlatMapping = Effect.fnUntraced(function* (
  source: string,
  fields: object,
) {
  const values = new Map<string, string | number>();
  for (const row of source.split(/\r?\n/)) {
    if (row === "") continue;
    if (row.includes("\ufffe") || row.includes("\uffff"))
      return yield* invalid();
    const match = line.exec(row);
    const name = match?.[1];
    const raw = match?.[2];
    if (!name || !raw || values.has(name) || !Object.hasOwn(fields, name))
      return yield* invalid();
    values.set(
      name,
      yield* Schema.decodeEffect(scalar)(raw).pipe(Effect.mapError(invalid)),
    );
  }
  return Object.fromEntries(values);
});

export const readPreferences = Effect.fn("config.parseFile")(function* (
  source: string,
) {
  return yield* Schema.decodeUnknownEffect(PreferencesFile)(
    yield* readFlatMapping(source, PreferencesFile.fields),
    { onExcessProperty: "error" },
  ).pipe(Effect.mapError(invalid));
});

export const exportPreferences = Effect.fn("config.exportFile")(function* (
  current: typeof ProjectConfig.Type,
) {
  const { scope, revision: expected, warningHours, guidance } = current;
  const file = PreferencesFile.make({
    version: PreferencesFile.fields.version.literal,
    ...scope,
    expected,
    warningHours,
    guidance,
  });
  const rows: string[] = [];
  for (const [key, value] of Object.entries(file)) {
    const raw = yield* Schema.encodeEffect(scalar)(value).pipe(
      Effect.mapError(invalid),
    );
    // JSON permits two literal code points excluded from YAML's printable set.
    const escaped = raw
      .replaceAll("\ufffe", "\\ufffe")
      .replaceAll("\uffff", "\\uffff");
    rows.push(key + ": " + escaped);
  }
  return rows.join("\n");
});

const sameScope = Schema.toEquivalence(ChangeScope);
const sameEdit = Schema.toEquivalence(ConfigPlanInput);
export const planPreferences = Effect.fn("config.planFile")(function* (
  file: typeof PreferencesFile.Type,
  get: Effect.Effect<typeof ProjectConfig.Type, PlanError>,
  plan: (
    input: typeof ConfigPlanInput.Type,
  ) => Effect.Effect<typeof ConfigPlan.Type, PlanError>,
) {
  const { expected, guidance, warningHours } = file;
  const current = yield* get;
  if (!sameScope(file, current.scope) || current.revision !== expected)
    return yield* conflict();
  if (!current.canEdit) return yield* PlanError.make({ phase: "access" });
  const edit = { expected, guidance, warningHours };
  const result = yield* plan(edit);
  if (!sameScope(file, result.current.scope) || !sameEdit(edit, result.apply))
    return yield* conflict();
  return result;
});
