import { Effect, Schema } from "effect";

import type { GitSettingsHistory } from "../src/hosts/git-settings-history.ts";
import type { Comparison, SyncChange } from "../src/hosts/hosted-change.ts";
import { hash } from "../src/hosts/import-site.ts";
import {
  CandidatePin,
  currentCandidatePin,
  EntryIdentity,
  PlanError,
  RepositoryPath,
  Revision,
} from "../src/preview-plan/index.ts";

// Both refs exist independently of the Change journal. A recreation at
// the same commit is still a new generation, even before a source report.
const samePin = Schema.toEquivalence(CandidatePin);
export function candidateRef(sync: typeof SyncChange.Type, index: 0 | 1) {
  const row = sync.change.candidates[index];
  const initial = row && currentCandidatePin(sync.change, row.candidateId);
  if (!initial || !row.available) throw new Error("Missing candidate branch");
  let pin = initial;
  let available = true;
  const change = (revision: typeof Revision.Type | null) => {
    pin = {
      ...pin,
      revision: revision ?? pin.revision,
      generation: CandidatePin.fields.generation.make(pin.generation + 1),
    };
    available = revision !== null;
  };
  const matches = (view: typeof Comparison.Type) => {
    const report = view.candidates[index];
    return report?.available === available && samePin(pin, report.pin);
  };
  const current = () => ({ pin, available });
  return {
    change,
    current,
    matches,
    matchesRequested: (
      view: typeof Comparison.Type,
      requested: typeof CandidatePin.Type,
    ) => available && samePin(pin, requested) && matches(view),
    removable: () =>
      pin.generation === initial.generation + (available ? 0 : 1),
    remove: () => {
      if (available) change(null);
    },
  };
}

interface Fixture {
  readonly head: string;
  readonly accepted: { readonly yaml: string } | null;
}
type Scenario =
  | "normal"
  | "late-approval"
  | "wrong-parent"
  | "wrong-file"
  | "rewind"
  | "merge"
  | "orphan"
  | "addition"
  | "deletion"
  | "empty-add"
  | "empty-remove"
  | "mode"
  | "unchanged"
  | "alternative-first"
  | "changed-after-sample"
  | "unreported-deletion"
  | "unreported-recreation"
  | "deleted-first"
  | "replaced-first"
  | "repeat-tip"
  | "reuse-change"
  | "reuse-branch"
  | "self-approval"
  | "other-intake";
const config = RepositoryPath.make("laranja.yaml");
const readme = RepositoryPath.make("README.md");
// Compare immediate root entries. Subtree identities cover every descendant
// and preserve empty directories that a recursive file listing would omit.
const RootEntry = Schema.Union([
  EntryIdentity,
  Schema.TemplateLiteral(["040000 tree ", Revision]),
]);
const Tree = Schema.Struct({
  revision: Revision,
  entries: Schema.ReadonlyMap(
    RepositoryPath.check(Schema.makeFilter((path) => !path.includes("/"))),
    RootEntry,
  ),
});
type GitTree = typeof Tree.Type;
// Every retained tree has already passed the schema at observation.
// Compare restored entries directly to that immutable reference.
function sameTree(retained: GitTree, local: GitTree) {
  return (
    retained.revision === local.revision &&
    local.entries instanceof Map &&
    retained.entries.size === local.entries.size &&
    [...retained.entries].every(
      ([path, entry]) => local.entries.get(path) === entry,
    )
  );
}
const decodeTree = Schema.decodeUnknownEffect(Tree, {
  onExcessProperty: "error",
});
const trustedTree = (input: GitTree) =>
  decodeTree(input).pipe(
    Effect.mapError(() => PlanError.make({ phase: "tree" })),
  );
const emptyPath = RepositoryPath.make("empty");
const emptyTree: typeof RootEntry.Type = `040000 tree ${hash("tree 0\0")}`;
const blob = (text: string, mode = "100644") =>
  EntryIdentity.make(mode + " blob " + hash(text));

function initialTree(current: Fixture): GitTree {
  const entries = new Map<typeof RepositoryPath.Type, typeof RootEntry.Type>([
    [readme, blob("Studio")],
    [emptyPath, emptyTree],
  ]);
  if (current.accepted) entries.set(config, blob(current.accepted.yaml));
  return { revision: Revision.make(current.head), entries };
}

// Model complete synthetic Git trees independently of the Change report.
function gitMove(
  current: Fixture,
  revision: string | undefined,
  text: string,
  scenario: Scenario,
  priorTree?: GitTree,
) {
  const unrelated = Revision.make("f".repeat(40));
  const parent =
    scenario === "wrong-parent" ? unrelated : Revision.make(current.head);
  const previous =
    scenario === "rewind" || scenario === "wrong-parent"
      ? unrelated
      : (priorTree?.revision ?? Revision.make(current.head));
  const parents = [parent];
  if (scenario === "merge") parents.push(unrelated);
  if (scenario === "orphan") parents.pop();
  const before = new Map((priorTree ?? initialTree(current)).entries);
  if (scenario === "unchanged") before.set(config, blob(text));
  const after = new Map(before);
  if (scenario === "empty-remove") after.delete(emptyPath);
  if (scenario === "empty-add")
    after.set(RepositoryPath.make("extra"), emptyTree);
  const file = scenario === "wrong-file" ? text + "\n" : text;
  after.set(config, blob(file));
  if (scenario === "deletion") after.delete(readme);
  if (scenario === "mode") after.set(readme, blob("Studio", "100755"));
  if (scenario === "addition")
    after.set(RepositoryPath.make("other.txt"), blob("Other"));
  // Explicit revisions identify fixed pilot fixtures and intentional
  // rewinds. Hash all parents and the full sorted tree for later attempts.
  const entries = [...after].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const commit =
    revision ?? hash(JSON.stringify([parents, entries])).slice(0, 40);
  return {
    previous: { revision: previous, entries: before },
    next: { revision: Revision.make(commit), entries: after },
    file,
    parents,
  };
}

function onlySettings(previous: GitTree, next: GitTree) {
  const paths = new Set([...previous.entries.keys(), ...next.entries.keys()]);
  const changed = [...paths].filter(
    (path) => previous.entries.get(path) !== next.entries.get(path),
  );
  return changed.length === 1 && changed[0] === config;
}

export {
  type Scenario,
  type GitTree,
  sameTree,
  trustedTree,
  config,
  blob,
  initialTree,
  gitMove,
  onlySettings,
};

// Rehearse the host's Git checks on independently retained synthetic trees.
export const reconcileTrees = Effect.fnUntraced(function* (
  history: readonly (GitSettingsHistory["history"][number] & {
    tree: GitTree | undefined;
  })[],
) {
  const seen = new Map<GitTree["revision"], GitTree>();
  let prior: GitTree | undefined;
  for (const { tree, archive, observed } of history) {
    if (!tree) return yield* PlanError.make({ phase: "tree" });
    const current = yield* trustedTree(tree);
    const saved = seen.get(current.revision);
    if (
      current.revision !== archive.head ||
      (saved && !sameTree(saved, current)) ||
      (observed &&
        (!prior ||
          observed.base !== prior.revision ||
          observed.head !== current.revision ||
          !onlySettings(prior, current) ||
          current.entries.get(config) !== blob(observed.yaml)))
    )
      return yield* PlanError.make({ phase: "tree" });
    seen.set(current.revision, current);
    prior = current;
  }
  if (!prior) return yield* PlanError.make({ phase: "tree" });
  return prior;
});
