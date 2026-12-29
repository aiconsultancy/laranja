import { Effect, Schema } from "effect";

import { PlanError } from "../errors.ts";
import { RepositoryPath, Revision, ServiceRoot } from "../schemas.ts";
import { sharedRootInputs, type Snapshot } from "../service.ts";
import { CandidatePin, ChangeScope, SourceAlias } from "./change.ts";

const Contribution = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  revision: Revision,
  paths: Schema.NonEmptyArray(ServiceRoot).check(Schema.isMaxLength(64)),
});
export const Inputs = Schema.Struct({
  pin: CandidatePin,
  contributions: Schema.NonEmptyArray(Contribution).check(
    Schema.isMaxLength(16),
  ),
});
type Contribution = typeof Contribution.Type;
type Trees = {
  readonly source: typeof SourceAlias.Type;
  readonly base: Snapshot;
  readonly head: Snapshot;
};

const sameScope = Schema.toEquivalence(ChangeScope);
const sameSource = Schema.toEquivalence(SourceAlias);
const refused = () => PlanError.make({ phase: "mismatch" });

function identity({ source }: Pick<Contribution, "source">) {
  // The three identifier grammars exclude slash.
  return [source.provider, source.connectionId, source.repositoryId].join("/");
}

export function validRegistration({ pin, contributions }: typeof Inputs.Type) {
  if (!pin.source || !sameScope(pin.scope, pin.source.scope)) return false;
  const seen = new Set<string>();
  let primary = false;
  for (const input of contributions) {
    const key = identity(input);
    if (
      !sameScope(pin.scope, input.source.scope) ||
      seen.has(key) ||
      new Set(input.paths).size !== input.paths.length
    )
      return false;
    seen.add(key);
    if (sameSource(pin.source, input.source)) {
      if (
        pin.base !== input.base ||
        pin.revision !== input.revision ||
        !input.paths.includes(pin.root)
      )
        return false;
      primary = true;
    }
  }
  return primary;
}

function entries(paths: Contribution["paths"], { head, base }: Trees) {
  const available = new Set([...head.files.keys(), ...base.files.keys()]);
  const selected = new Set<typeof RepositoryPath.Type>();
  for (const root of paths) {
    const prefix = root + "/";
    let present = root === ".";
    for (const path of available) {
      if (root === "." || path === String(root) || path.startsWith(prefix)) {
        selected.add(path);
        present = true;
      }
    }
    if (!present) return;
  }
  for (const path of available)
    if (sharedRootInputs.includes(path)) selected.add(path);
  return [...selected].sort().map((path) => ({
    path,
    before: base.files.get(path)?.entryIdentity ?? null,
    after: head.files.get(path)?.entryIdentity ?? null,
  }));
}

/** The host supplies the complete registered inputs and reads authorised, immutable
 * trees. Selecting paths does not grant access or establish evidence reuse. */
export const planInputs = Effect.fn("preview-plan.inputs")(function* (
  registration: unknown,
  read: (input: Contribution) => Effect.Effect<Trees, PlanError>,
) {
  const inputs = yield* Schema.decodeUnknownEffect(Inputs)(registration, {
    onExcessProperty: "error",
  }).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
  if (!validRegistration(inputs)) return yield* refused();
  const contributions = yield* Effect.forEach(
    inputs.contributions,
    Effect.fnUntraced(function* (input) {
      const trees = yield* read(input);
      if (
        !sameSource(trees.source, input.source) ||
        trees.head.revision !== input.revision ||
        trees.base.revision !== input.base
      )
        return yield* refused();
      const files = entries(input.paths, trees);
      if (!files) return yield* refused();
      return { ...input, paths: [...input.paths].sort(), files };
    }),
  );
  contributions.sort((left, right) => {
    const a = identity(left);
    const b = identity(right);
    return a === b ? 0 : a < b ? -1 : 1;
  });
  return {
    advisory: true,
    pin: inputs.pin,
    contributions,
    changed: contributions.some((input) =>
      input.files.some((file) => file.before !== file.after),
    ),
  } as const;
});
