import { Effect, Schema, Struct } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { hash } from "./import-site.ts";
import {
  ManagedPreviewCatalog,
  ManagedPreviewChoices,
  planManagedPreview,
} from "./managed-preview.ts";

const References = ManagedPreviewChoices.mapFields(Struct.omit(["recipe"]));
const fingerprint = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("ManagedPreviewFingerprint"));
// Decode only the operator’s independently retained record for this operation.
// The brand checks syntax. The host checks custody and origin.
export const ManagedPreviewReservationPin = fingerprint.pipe(
  Schema.brand("ManagedPreviewReservationPin"),
);
export const ManagedPreviewFile = Schema.Struct({
  version: Schema.Literal(1),
  fingerprint,
  bindings: References.fields.bindings,
});
const file = Schema.fromJsonString(ManagedPreviewFile);
const snapshot = Schema.fromJsonString(
  Schema.Struct({
    target: ManagedPreviewCatalog.fields.target,
    catalog: ManagedPreviewCatalog.fields.bindings,
    selected: References.fields.bindings,
  }),
);
const invalid = () => PlanError.make({ phase: "arguments" });
const mismatch = () => PlanError.make({ phase: "mismatch" });
const strict = { onExcessProperty: "error" } as const;
const catalogOf = (trustedCatalog: unknown) =>
  Schema.decodeUnknownEffect(ManagedPreviewCatalog)(
    trustedCatalog,
    strict,
  ).pipe(Effect.mapError(() => PlanError.make({ phase: "evidence" })));

// Freeze every effective alias, including defaults. Domain and TLS readiness
// are live observations, so the planner checks them again on import.
const project = Effect.fnUntraced(function* (
  current: unknown,
  reserved: unknown,
  catalog: typeof ManagedPreviewCatalog.Type,
  choices: typeof References.Type | undefined,
) {
  const plan = yield* planManagedPreview(current, reserved, catalog, choices);
  const selected: Array<(typeof References.Type.bindings)[number]> = [];
  for (const binding of plan.bindings) {
    if (binding.status !== "selected") return yield* mismatch();
    selected.push({ variable: binding.variable, alias: binding.alias });
  }
  const bytes = yield* Schema.encodeEffect(snapshot)({
    target: catalog.target,
    catalog: catalog.bindings,
    selected,
  }).pipe(Effect.mapError(mismatch));
  const pin = fingerprint.make(hash("laranja/managed-preview/v1\0" + bytes));
  const manifest = yield* Schema.encodeEffect(file)({
    version: 1,
    fingerprint: pin,
    bindings: selected,
  }).pipe(Effect.mapError(mismatch));
  return { plan, manifest, fingerprint: pin };
});

export const exportManagedPreview = Effect.fn("hosts.exportManagedPreview")(
  function* (
    current: unknown,
    reserved: unknown,
    trustedCatalog: unknown,
    overrides?: unknown,
  ) {
    const catalog = yield* catalogOf(trustedCatalog);
    const choices =
      overrides === undefined
        ? undefined
        : yield* Schema.decodeUnknownEffect(References)(overrides, strict).pipe(
            Effect.mapError(invalid),
          );
    const { manifest, fingerprint } = yield* project(
      current,
      reserved,
      catalog,
      choices,
    );
    return {
      manifest,
      fingerprint: ManagedPreviewReservationPin.make(fingerprint),
    };
  },
);

// The host must retain the first fingerprint independently per operation.
// An untrusted manifest can never nominate its own expected fingerprint.
export const importManagedPreview = Effect.fn("hosts.importManagedPreview")(
  function* (
    current: unknown,
    reserved: unknown,
    trustedCatalog: unknown,
    retained: typeof ManagedPreviewReservationPin.Type,
    source: string,
  ) {
    if (typeof source !== "string" || source.length > 8192)
      return yield* invalid();
    const input = yield* Schema.decodeEffect(file)(source, strict).pipe(
      Effect.mapError(invalid),
    );
    if (input.fingerprint !== retained) return yield* mismatch();
    const catalog = yield* catalogOf(trustedCatalog);
    const result = yield* project(current, reserved, catalog, {
      target: catalog.target,
      bindings: input.bindings,
    });
    // Exact equality rejects duplicate keys, partial selections and alternate encodings.
    if (result.manifest !== source) return yield* mismatch();
    return result.plan;
  },
);
