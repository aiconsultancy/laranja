import { Effect, Option, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import type {
  GitSettingsRecovery,
  SourceReport,
  SettingsDecisionEvidence,
  SettingsCandidate,
  SettingsRead,
} from "../src/hosts/git-settings-history.ts";
import {
  GitSettingsArchive,
  GitSettingsLoad,
  type GitSettingsObservation,
  GitSettingsSnapshot,
  settingsScopesMatch,
} from "../src/hosts/git-settings.ts";
import { type Comparison, ChangeQuery } from "../src/hosts/hosted-change.ts";
import { configKey, GitConfigFence } from "../src/hosts/project-config.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { access, samePolicy, signed } from "./git-settings-actors.ts";
import {
  type GitTree,
  sameTree,
  trustedTree,
  config,
  blob,
  initialTree,
} from "./git-settings-tree.ts";
import { authorize, type fixture } from "./site-fixture.ts";
type Snapshot = typeof GitSettingsSnapshot.Type;
const strict = { onExcessProperty: "error" } as const;
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);

// Full retained records keep the pre-decision observation even when a move
// is overtaken or closes without an acceptance. Never hand these to clients.
function evidence(
  archive: typeof GitSettingsArchive.Type,
  policy: Snapshot["policy"],
  locked: Snapshot["locked"],
  tree: GitTree | undefined,
  {
    observed,
    comparison,
    journalAtMove,
    candidateAtMove,
    refresh,
    decision,
    reports = [],
  }: {
    observed?: typeof GitSettingsObservation.Type | undefined;
    comparison?: typeof Comparison.Type | undefined;
    journalAtMove?: string | undefined;
    candidateAtMove?: typeof SettingsCandidate.Type;
    refresh?: typeof SettingsRead.Type;
    decision?: typeof SettingsDecisionEvidence.Type;
    reports?: readonly SourceReport[];
  } = {},
) {
  return structuredClone({
    archive,
    policy,
    locked,
    tree,
    observed,
    comparison,
    journalAtMove,
    candidateAtMove,
    refresh,
    decision,
    reports,
  });
}

interface Recovery extends GitSettingsRecovery {
  readonly attempts: number;
  readonly allocations: readonly (typeof ChangeQuery.Type.changeId)[];
  readonly history: readonly ReturnType<typeof evidence>[];
}

export function allocation(attempt: number) {
  return ChangeQuery.fields.changeId.make(
    attempt === 1 ? "settings" : "patch-" + attempt,
  );
}

// Attempt allocation is independent of protected moves. A failed
// submission can already own a journal without changing the generation.
function validCounter({ attempts, history, allocations }: Recovery) {
  if (!Array.isArray(allocations) || attempts !== allocations.length)
    return false;
  for (const [index, id] of allocations.entries())
    if (id !== allocation(index + 1)) return false;
  let previous = -1;
  for (const { comparison } of history) {
    if (!comparison) continue;
    const index = allocations.indexOf(
      comparison.proposal.changeId,
      previous + 1,
    );
    if (index < 0) return false;
    previous = index;
  }
  return true;
}

const reserve = Effect.fnUntraced(function* (
  { snapshot, retained: initial }: typeof GitSettingsLoad.Type,
  storage: ReturnType<typeof fixture>,
  priorTree?: GitTree,
  recovery?: Recovery,
) {
  if (recovery && !validCounter(recovery))
    return yield* PlanError.make({ phase: "store" });
  const { policy: originPolicy, locked } = recovery?.live ?? snapshot;
  if (
    originPolicy.issuer !== access.issuer ||
    originPolicy.audience !== access.audience
  )
    return yield* PlanError.make({ phase: "conflict" });
  const tree = yield* trustedTree(
    priorTree === undefined ? initialTree(snapshot) : priorTree,
  );
  const tip = snapshot.incoming ?? snapshot.accepted;
  if (
    tree.revision !== snapshot.head ||
    (tip?.head === tree.revision && tree.entries.get(config) !== blob(tip.yaml))
  )
    return yield* PlanError.make({ phase: "tree" });
  const { settings, values } = storage;
  const scopeKey = configKey(originPolicy, snapshot.source.scope);
  const marker = yield* Schema.encodeEffect(
    Schema.fromJsonString(GitConfigFence),
  )({
    key: scopeKey,
    owner: "git",
  });
  // Independent operator custody. Recovery can replace the local pair,
  // never this archive or the live controls.
  const operator = {
    allocations: [...(recovery?.allocations ?? [])],
    reservation: recovery?.reservation ?? structuredClone(initial),
    history: recovery
      ? [...recovery.history]
      : [evidence(initial, originPolicy, locked, tree)],
    policy: originPolicy,
    locked: structuredClone(locked),
    get live() {
      return { policy: this.policy, locked: this.locked };
    },
  };
  const reservation = storage.reserveKey(
    scopeKey,
    marker,
    () => operator.policy,
  );
  if (!reservation) return yield* PlanError.make({ phase: "conflict" });
  const projected = () => values.get(scopeKey) === marker;
  const ledger: {
    snapshot: unknown;
    archived: typeof GitSettingsArchive.Type | null;
    tree: GitTree | undefined;
  } = {
    tree,
    snapshot: structuredClone(snapshot),
    archived: structuredClone(initial),
  };
  return {
    settings,
    values,
    scopeKey,
    owns: () => projected() && reservation.owns(),
    reserved: reservation.owns,
    ledger,
    operator,
    attempts: recovery?.attempts ?? 0,
    projected,
    matchesJournal: reservation.matches,
    reports: reservation.between,
    signed: (jwt: string) =>
      signed(jwt, operator.policy, () =>
        reservation.owns() ? operator.policy : undefined,
      ),
  };
});
type Project = Effect.Success<ReturnType<typeof reserve>>;
const readArchive = Schema.decodeUnknownOption(GitSettingsArchive, strict);
const sameHistory = Schema.toEquivalence(GitSettingsArchive);
const sameLocks = Schema.toEquivalence(GitSettingsSnapshot.fields.locked);
function retainedHistory({ ledger, operator }: Project) {
  const local = readArchive(ledger.archived);
  const latest = operator.history.at(-1)?.archive;
  return latest && Option.isSome(local) && sameHistory(latest, local.value)
    ? latest
    : null;
}

// No suspension between advancing the independently held evidence and
// replacing the local pair. A partial write leaves a mismatch.
function commit(
  project: Project,
  snapshot: unknown,
  archive: typeof GitSettingsArchive.Type,
  details?: Parameters<typeof evidence>[4],
  tree = project.ledger.tree,
) {
  const local = structuredClone({ snapshot, archived: archive, tree });
  const { history, policy, locked } = project.operator;
  history.push(evidence(archive, policy, locked, tree, details));
  project.ledger = local;
}
function currentControls({ ledger: { snapshot, tree }, operator }: Project) {
  const retained = operator.history.at(-1)?.tree;
  return (
    Schema.is(GitSettingsSnapshot)(snapshot) &&
    settingsScopesMatch(snapshot) &&
    tree !== undefined &&
    retained !== undefined &&
    tree.revision === snapshot.head &&
    sameTree(retained, tree) &&
    samePolicy(snapshot.policy, operator.policy) &&
    sameLocks(snapshot.locked, operator.locked)
  );
}
const projectReader = (project: Project) => ({
  current: () =>
    project.owns() && currentControls(project)
      ? structuredClone(project.ledger.snapshot)
      : undefined,
  retained: () => structuredClone(retainedHistory(project)),
  confirmRead: (expected: Snapshot) => {
    const current = load(project);
    return (
      project.reserved() &&
      current !== undefined &&
      sameSnapshot(expected, current)
    );
  },
  verify: authorize,
});
const decodeLoad = Schema.decodeUnknownOption(GitSettingsLoad, strict);
function load(project: Project) {
  if (!currentControls(project)) return undefined;
  const read = decodeLoad({
    snapshot: project.ledger.snapshot,
    retained: retainedHistory(project),
  });
  return Option.getOrUndefined(read)?.snapshot;
}

// Commit control changes before consulting the local projection. Mirror
// them only if the projection matched the previous operator record.
function updateControls(
  project: Project,
  change: Pick<Snapshot, "policy"> | Pick<Snapshot, "locked">,
) {
  const previous = { ...project.operator };
  Object.assign(project.operator, structuredClone(change));
  const snapshot = load({ ...project, operator: previous });
  if (!snapshot) return;
  project.ledger = {
    ...project.ledger,
    snapshot: { ...snapshot, ...structuredClone(change) },
  };
}

const policyControl = (project: Project) =>
  Effect.fnUntraced(function* (input: typeof Policy.Encoded) {
    const policy = yield* Schema.decodeEffect(Policy)(input);
    if (
      !policy.changeScope ||
      configKey(policy, policy.changeScope) !== project.scopeKey
    )
      return yield* PlanError.make({ phase: "conflict" });
    updateControls(project, { policy });
  });

// The host cannot select the outcome. It checks that the supplied pair
// closes just the pending move without changing earlier history.
function closesTip(
  expected: Snapshot,
  next: Snapshot,
  archive: typeof GitSettingsArchive.Type,
) {
  const { incoming, ...prior } = expected;
  if (
    !incoming ||
    Option.isNone(decodeLoad({ snapshot: next, retained: archive }))
  )
    return false;
  const closed = { ...prior, settled: [...prior.settled, incoming.head] };
  return sameSnapshot(
    next,
    next.acceptedHead === incoming.head
      ? {
          ...closed,
          acceptedHead: incoming.head,
          base: incoming.base,
          prior: incoming.proposal.current,
          accepted: {
            ...incoming,
            version: 1,
            lockedAtAcceptance: expected.locked,
          },
        }
      : { ...closed, rejected: [...prior.rejected, incoming.head] },
  );
}

export {
  type Recovery,
  type Project,
  reserve,
  commit,
  load,
  projectReader,
  policyControl,
  updateControls,
  closesTip,
  sameSnapshot,
  decodeLoad,
};
