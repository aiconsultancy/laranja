import { expect } from "bun:test";

import { Clock, Effect, Option, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  changeReviewDigest,
  coordinateSettingsChange,
} from "../src/hosts/change-coordinator.ts";
import {
  GitSettingsArchive,
  GitSettingsLoad,
  settingsArchive,
  GitSettingsObservation,
  GitSettingsReceipt,
  GitSettingsSnapshot,
  observeSettingsMove,
  verifySettingsAcceptance,
  proposeSettings,
  reviewSettingsPatch,
} from "../src/hosts/git-settings.ts";
import {
  ChangeDecision,
  Comparison,
  SyncChange,
} from "../src/hosts/hosted-change.ts";
import { hash } from "../src/hosts/import-site.ts";
import { configKey, GitConfigFence } from "../src/hosts/project-config.ts";
import {
  CandidatePin,
  EntryIdentity,
  PlanError,
  RepositoryPath,
  Revision,
  SourceAlias,
} from "../src/preview-plan/index.ts";
import { candidate } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

const scope = { organizationId: "studio", projectId: "shop" };
const source = {
  scope,
  provider: "github",
  connectionId: "e".repeat(64),
  repositoryId: "1234",
  ref: "refs/heads/main",
};
const access = {
  ...policy,
  changeScope: scope,
  members: [
    ...policy.members,
    { principal: "user:reviewer", team: "ops" },
    { principal: "user:reporter", team: "ops" },
  ],
};
const recoveryPolicy = {
  ...access,
  members: [
    ...access.members,
    { principal: "user:new-owner", team: "ops" },
    { principal: "user:new-reviewer", team: "ops" },
  ],
};

const base = "a".repeat(40);
const head = "b".repeat(40);
const prior = {
  scope,
  origin: "default",
  revision: 0,
  guidance: "",
  warningHours: 2,
};
const state = {
  owner: "git",
  source,
  base,
  head: base,
  refGeneration: 0,
  settled: [],
  policy: access,
  prior,
  locked: { guidance: false, warningHours: false },
  accepted: null,
  acceptedHead: null,
  rejected: [],
};
const advance = (previous: { refGeneration: number }, head: string) => ({
  head,
  refGeneration: previous.refGeneration + 1,
});
const firstMove = { ...state, ...advance(state, head) };
const initialized = {
  ...firstMove,
  acceptedHead: head,
  settled: [head],
};
const request = (jwt = owner) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": jwt },
  });
const strict = { onExcessProperty: "error" } as const;
const samePolicy = Schema.toEquivalence(Policy);
const sameObservation = Schema.toEquivalence(GitSettingsObservation);
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
const sameReview = Schema.toEquivalence(Comparison);
const samePin = Schema.toEquivalence(CandidatePin);
const sameSource = Schema.toEquivalence(CandidatePin.fields.source);
type Snapshot = typeof GitSettingsSnapshot.Type;
type Archive = () => ReturnType<typeof settingsArchive> | null;
// Seed independent synthetic histories only at setup or at a verified transition.
function retain(snapshot: unknown) {
  if (!Schema.is(GitSettingsSnapshot)(snapshot))
    throw new Error("Missing Git history");
  const saved = settingsArchive(snapshot);
  return () => structuredClone(saved);
}
const empty = retain(state);
const host = (snapshot: unknown, retained: Archive = empty) => ({
  current: () => snapshot,
  retained,
  verify: authorize,
});
const loseReply = (
  durable: Parameters<typeof verifySettingsAcceptance>[0],
) => ({
  ...durable,
  recordIfCurrent: (...args: Parameters<typeof durable.recordIfCurrent>) => {
    durable.recordIfCurrent(...args);
    throw new Error("Lost response");
  },
});
const restart = Effect.fnUntraced(function* (from: ReturnType<typeof host>) {
  const snapshot = yield* Schema.decodeUnknownEffect(GitSettingsSnapshot)(
    from.current(),
  );
  const codec = Schema.fromJsonString(GitSettingsSnapshot);
  return yield* Schema.decodeEffect(codec)(
    yield* Schema.encodeEffect(codec)(snapshot),
  );
});
const yaml = `version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: "Check navigation."
warningHours: 4`;

const signed = (jwt: string, policy: typeof Policy.Encoded = access) =>
  authorize(JSON.stringify(policy), request(jwt));
type Fixture = Omit<
  typeof state,
  "accepted" | "acceptedHead" | "rejected" | "settled" | "policy"
> & {
  policy: typeof Policy.Encoded;
  settled: readonly string[];
  acceptedHead: string | null;
  rejected: readonly string[];
  accepted: typeof GitSettingsReceipt.Type | null;
};
function target(current: Fixture, attempt: number) {
  if (attempt === 1 && current.refGeneration === 0)
    return { changeId: "settings", revision: head };
  if (attempt === 1 && current.refGeneration === 1)
    return { changeId: "restore", revision: "c".repeat(40) };
  return {
    changeId: "patch-" + attempt,
    revision: undefined,
  };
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
  | "repeat-tip"
  | "reuse-change"
  | "reuse-branch"
  | "self-approval"
  | "other-intake";
const config = RepositoryPath.make("laranja.yaml");
const readme = RepositoryPath.make("README.md");
// Compare immediate root entries. Subtree identities cover every descendant
// and preserve empty directories that a recursive file listing would omit.
type RootEntry = typeof EntryIdentity.Type | `040000 tree ${string}`;
interface GitTree {
  readonly revision: typeof Revision.Type;
  readonly entries: ReadonlyMap<typeof RepositoryPath.Type, RootEntry>;
}
const emptyPath = RepositoryPath.make("empty");
const emptyTree: RootEntry = `040000 tree ${hash("tree 0\0")}`;
const blob = (text: string, mode = "100644") =>
  EntryIdentity.make(mode + " blob " + hash(text));

function initialTree(current: Fixture): GitTree {
  const entries = new Map<typeof RepositoryPath.Type, RootEntry>([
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

// Full retained records keep the pre-decision observation even when a move
// is overtaken or closes without an acceptance. Never hand these to clients.
function evidence(
  archive: typeof GitSettingsArchive.Type,
  policy: Snapshot["policy"],
  locked: Snapshot["locked"],
  tree: GitTree | undefined,
  observed?: typeof GitSettingsObservation.Type,
) {
  return structuredClone({ archive, policy, locked, tree, observed });
}

// One operator reservation per store and project, outside the local
// projection. An interrupted or lost reservation needs reconciliation.
const reservations = new WeakMap<
  ReturnType<typeof fixture>["values"],
  Set<string>
>();
const reserve = Effect.fnUntraced(function* (
  current: Fixture,
  storage: ReturnType<typeof fixture>,
  retained: Archive,
) {
  const originPolicy = yield* Schema.decodeEffect(Policy)(current.policy);
  const initial = yield* Schema.decodeUnknownEffect(
    GitSettingsArchive,
    strict,
  )(retained());
  const { env, values } = storage;
  const scopeKey = configKey(
    originPolicy,
    yield* Schema.decodeEffect(SourceAlias.fields.scope)(current.source.scope),
  );
  const marker = yield* Schema.encodeEffect(
    Schema.fromJsonString(GitConfigFence),
  )({
    key: scopeKey,
    owner: "git",
  });
  const keys = reservations.get(values) ?? new Set<string>();
  if (keys.has(scopeKey)) return yield* PlanError.make({ phase: "conflict" });
  keys.add(scopeKey);
  reservations.set(values, keys);
  const owns = () => values.get(scopeKey) === marker;
  const reserved = yield* Effect.promise(() =>
    env.STORE.put(scopeKey, marker, { onlyIf: { etagDoesNotMatch: "*" } }),
  );
  if (!reserved) return yield* PlanError.make({ phase: "conflict" });
  // Independent operator custody. Recovery can replace the local pair,
  // never this archive or the live controls.
  const operator = {
    history: [
      evidence(initial, originPolicy, current.locked, initialTree(current)),
    ],
    policy: originPolicy,
    locked: structuredClone(current.locked),
  };
  const ledger: {
    snapshot: unknown;
    archived: ReturnType<Archive>;
    tree: GitTree | undefined;
  } = {
    tree: undefined,
    snapshot: undefined,
    archived: structuredClone(initial),
  };
  return { env, values, scopeKey, owns, ledger, operator, attempts: 0 };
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
  tree = project.ledger.tree,
  observed?: typeof GitSettingsObservation.Type,
) {
  const local = structuredClone({ snapshot, archived: archive, tree });
  const { history, policy, locked } = project.operator;
  history.push(evidence(archive, policy, locked, tree, observed));
  project.ledger = local;
}
function currentControls({ ledger: { snapshot, tree }, operator }: Project) {
  const retained = operator.history.at(-1)?.tree;
  return (
    Schema.is(GitSettingsSnapshot)(snapshot) &&
    tree !== undefined &&
    retained !== undefined &&
    tree.revision === snapshot.head &&
    retained.revision === tree.revision &&
    tree.entries.size === retained.entries.size &&
    [...retained.entries].every(
      ([path, entry]) => tree.entries.get(path) === entry,
    ) &&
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

// A closed move is still the authoritative parent of the next patch.
const observeTree = Effect.fnUntraced(function* (
  project: Project,
  prior: Project["ledger"],
  tree: GitTree,
  incoming?: Snapshot["incoming"],
) {
  const snapshot = load(project);
  if (!snapshot || project.ledger !== prior || snapshot.head === tree.revision)
    return yield* PlanError.make({ phase: "conflict" });
  const observed = structuredClone(tree);
  const moved = yield* observeSettingsMove(
    snapshot,
    observed.revision,
    incoming,
  );
  if (!project.owns() || project.ledger !== prior)
    return yield* PlanError.make({ phase: "conflict" });
  commit(project, moved, settingsArchive(moved), observed, incoming);
  if (incoming && !moved.incoming)
    return yield* PlanError.make({ phase: "conflict" });
});

const submitPatch = Effect.fnUntraced(function* (
  project: Project,
  text: string,
  current: Fixture,
  scenario: Scenario,
  priorTree?: GitTree,
) {
  const { env, values, scopeKey, owns } = project;
  const prior = project.ledger;
  const liveProject = projectReader(project);
  const reader =
    prior.snapshot === undefined
      ? host(current, liveProject.retained)
      : liveProject;
  const originPolicy = yield* Schema.decodeEffect(Policy)(current.policy);
  const replacement =
    current.accepted !== null &&
    current.policy.members.some(
      (member) => member.principal === "user:new-owner",
    );
  // Failed attempts can leave a journal behind without advancing Git.
  const attempt = target(current, ++project.attempts);
  const id = attempt.changeId;
  const revision =
    scenario === "repeat-tip" ? "c".repeat(40) : attempt.revision;
  const changeId = scenario === "reuse-change" ? "settings" : id;
  const git = gitMove(current, revision, text, scenario, priorTree);
  const authorToken = replacement
    ? yield* Effect.promise(() => sign("new-owner"))
    : owner;
  const author = yield* signed(authorToken, current.policy);
  const token = yield* Effect.promise(() =>
    sign(replacement ? "new-reviewer" : "reviewer"),
  );
  const reviewer = yield* signed(token, current.policy);
  const intake = yield* proposeSettings(reader, request(authorToken), text);
  // A second eligible Admin can submit the same bytes. Even a genuine
  // approval for that other patch cannot stand in for the retained intake.
  const proposed =
    scenario === "other-intake"
      ? yield* proposeSettings(
          reader,
          request(yield* Effect.promise(() => sign("reporter"))),
          text,
        )
      : structuredClone(intake);
  const patch = yield* reviewSettingsPatch(reader, request(token), proposed);
  const proposal = {
    changeId,
    version: 1,
    owner: "Studio",
    intent: "Review the preview earlier",
    outcome: "Reviewers see the warning in time",
    constraints: ["Keep expiry unchanged"],
    examples: ["Warn four hours before expiry"],
    evidence: ["Check the project plan"],
  };
  const proposalDigest = hash(
    yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(proposal),
  );
  // Authoritative branch state exists independently of coordinator reports.
  let live = {
    source: yield* Schema.decodeUnknownEffect(SourceAlias)({
      ...current.source,
      ref: "refs/heads/" + (scenario === "reuse-branch" ? "settings" : id),
    }),
    revision: git.next.revision,
    generation: CandidatePin.fields.generation.make(1),
    available: true,
  };
  const sync = yield* Schema.decodeUnknownEffect(SyncChange)({
    action: "sync",
    expected: 0,
    change: {
      scope,
      changeId: proposal.changeId,
      proposals: [{ proposal, proposalDigest }],
      candidates: [
        {
          ...candidate,
          base: patch.base,
          ...live,
          specification: patch.digest,
        },
        {
          ...candidate,
          candidateId: "other",
          base: patch.base,
          revision: git.next.revision,
          source: { ...source, ref: "refs/heads/" + id + "-alternative" },
          specification: "d".repeat(64),
        },
      ],
      legacyImports: [],
      evidence: [],
      selections: [],
    },
  });
  // This ref can move independently of reports to the coordinator. A
  // delete/recreate at the same SHA must still advance the live generation.
  const changeCandidate = (revision: typeof Revision.Type | null) => {
    live = {
      ...live,
      available: revision !== null,
      revision: revision ?? live.revision,
      generation: CandidatePin.fields.generation.make(live.generation + 1),
    };
  };
  // The source operator can report a patch proposed by another Admin.
  const reporter = replacement
    ? author
    : yield* signed(
        yield* Effect.promise(() => sign("reporter")),
        current.policy,
      );
  if (!owns() || project.ledger !== prior)
    return yield* PlanError.make({ phase: "conflict" });
  const pending = yield* coordinateSettingsChange(env.STORE, reporter, sync);
  const key = [...values.keys()].find((key) => hash(key) === pending.streamId);
  if (!key) return yield* Effect.die("Missing Change journal");
  const journalMatches = (view: typeof Comparison.Type) => {
    const bytes = values.get(key);
    return (
      view.streamId === pending.streamId &&
      bytes !== undefined &&
      changeReviewDigest(originPolicy, bytes) === view.review
    );
  };
  const move = (view: typeof Comparison.Type) => {
    if (!journalMatches(view))
      return Effect.die("Journal moved before protected update");
    const { parents, previous, next, file } = git;
    if (
      parents.length !== 1 ||
      parents[0] !== previous.revision ||
      previous.revision === next.revision ||
      !onlySettings(previous, next) ||
      next.entries.get(config) !== blob(file)
    )
      return Effect.fail(PlanError.make({ phase: "tree" }));
    const row = view.candidates.find(
      (row) => row.pin.candidateId === candidate.candidateId,
    );
    if (!row) return Effect.die("Missing candidate at the protected move");
    const event = view.history?.findLast(
      (entry) =>
        entry.action === "approve" && entry.candidateId === row.pin.candidateId,
    );
    return Schema.decodeUnknownEffect(GitSettingsObservation)({
      source: current.source,
      base: previous.revision,
      ...advance(current, next.revision),
      path: config,
      mode: "100644",
      yaml: file,
      streamId: view.streamId,
      sequenceAtMove: view.sequence,
      proposal: intake,
      pin: row.pin,
      approvalSequence:
        event &&
        event.generation === row.pin.generation &&
        event.revision === row.pin.revision
          ? event.sequence
          : null,
    });
  };
  const early = scenario === "late-approval" ? yield* move(pending) : undefined;
  const decision = yield* Schema.decodeEffect(ChangeDecision)({
    action: "approve",
    expected: pending.sequence,
    review: pending.review,
    changeId: proposal.changeId,
    candidateId: candidate.candidateId,
    reason: "Checked the warning and guidance.",
  });
  if (!owns() || project.ledger !== prior)
    return yield* PlanError.make({ phase: "conflict" });
  const approved = yield* coordinateSettingsChange(
    env.STORE,
    scenario === "self-approval" ? author : reviewer,
    decision,
  );
  const { approval, approvalStatus, pin } = approved.candidates[0];
  if (
    !approval ||
    approvalStatus !== "current" ||
    pin.specification !== patch.digest
  )
    return yield* Effect.die("Missing signed approval for the patch");
  function candidateMatches(
    view: typeof Comparison.Type,
    requested: typeof pin,
  ) {
    const row = view.candidates.find(
      (row) => row.pin.candidateId === requested.candidateId,
    );
    return (
      row?.available &&
      live.available &&
      samePin(requested, row.pin) &&
      requested.generation === live.generation &&
      requested.revision === live.revision &&
      sameSource(requested.source, live.source)
    );
  }
  const retire = (which: "all" | "alternative") =>
    Effect.gen(function* () {
      const ledger = project.ledger;
      const policy =
        ledger.snapshot === undefined ? originPolicy : load(project)?.policy;
      if (!owns() || !policy)
        return yield* PlanError.make({ phase: "conflict" });
      const actor = yield* signed(authorToken, policy);
      const view = yield* coordinateSettingsChange(env.STORE, actor, {
        changeId: pin.changeId,
      });
      const now = yield* Clock.currentTimeMillis;
      // Journal access alone does not permit a source update.
      if (
        !view.settings?.canReport ||
        actor.principal !== intake.author ||
        !actor.sessionActiveAt(now)
      )
        return yield* Effect.fail(new Response(null, { status: 403 }));
      if (
        !owns() ||
        project.ledger !== ledger ||
        !journalMatches(view) ||
        !candidateMatches(view, pin)
      )
        return yield* PlanError.make({ phase: "conflict" });
      // Removal can occur before the coordinator sees it.
      if (which === "all" && live.available) changeCandidate(null);
      const deleted = yield* Schema.decodeEffect(SyncChange)({
        ...sync,
        expected: view.sequence,
        change: {
          ...sync.change,
          candidates: sync.change.candidates.map((c) =>
            c.candidateId === pin.candidateId
              ? { ...c, ...live }
              : {
                  ...c,
                  available: false,
                  generation: c.generation + 1,
                },
          ),
        },
      });
      const latest = yield* coordinateSettingsChange(env.STORE, actor, deleted);
      expect(latest.candidates[0].available).toBe(which === "alternative");
      if (which === "all" || samePolicy(originPolicy, policy))
        expect(latest.candidates[0].approvalStatus).toBe(
          which === "all" ? "stale" : "current",
        );
      return { review: latest, policy };
    });
  const atMove =
    scenario === "alternative-first"
      ? (yield* retire("alternative")).review
      : approved;
  const observed = structuredClone(early ?? (yield* move(atMove)));
  // Build the submitted claim separately. A later approval or another
  // author cannot change the observation retained at the protected move.
  const incoming = {
    ...structuredClone(observed),
    proposal: proposed,
    approvalSequence: approved.sequence,
    pin,
    review: atMove,
  };
  // Standalone test writers can seed a damaged projection. Derive their
  // archive from the previous history and move, never the supplied projection.
  const { snapshot: previous } = yield* Schema.decodeUnknownEffect(
    GitSettingsLoad,
    strict,
  )({ snapshot: current, retained: retainedHistory(project) });
  const authenticated =
    observed.approvalSequence === null
      ? undefined
      : {
          ...structuredClone(observed),
          approvalSequence: observed.approvalSequence,
          review: atMove,
        };
  const moved = yield* observeSettingsMove(
    previous,
    git.next.revision,
    authenticated,
  );
  const loseArchive = () => {
    project.ledger = { ...project.ledger, archived: null };
  };
  const locks = Effect.fnUntraced(function* (locked: Snapshot["locked"]) {
    const snapshot = load(project);
    if (!snapshot) return yield* Effect.die("Missing snapshot");
    project.operator.locked = structuredClone(locked);
    project.ledger = {
      ...project.ledger,
      snapshot: { ...snapshot, locked: structuredClone(locked) },
    };
  });
  const advanceRef = (tree: GitTree) =>
    observeTree(project, project.ledger, tree);
  // Capture an authenticated comparison, never a later version of its bytes.
  // At commit compare its digest directly to the live coordinator store.
  const bind = (
    comparison: typeof Comparison.Type,
    policy = originPolicy,
    observation = observed,
    refreshed = false,
  ) => {
    const view = structuredClone(comparison);
    return (initial?: unknown) => {
      if (initial !== undefined) {
        if (project.ledger.snapshot !== undefined)
          throw new Error("Settings snapshot already initialized");
        if (project.ledger !== prior || !owns())
          throw new Error("Settings history changed");
        // A standalone refresh can precede projection setup. Retain the
        // actual move first, then append the authenticated comparison.
        if (refreshed)
          commit(project, moved, settingsArchive(moved), git.next, observed);
        // This one-time standalone setup also selects the simulated live
        // controls. Recovery on a shared handle cannot initialise them.
        project.operator.policy = structuredClone(policy);
        if (Schema.is(GitSettingsSnapshot)(initial))
          project.operator.locked = structuredClone(initial.locked);
        const checked =
          refreshed && moved.incoming
            ? { ...moved, incoming: { ...moved.incoming, review: view } }
            : moved;
        commit(
          project,
          initial,
          settingsArchive(checked),
          git.next,
          refreshed ? undefined : observed,
        );
      }
      return {
        ...liveProject,
        recordIfCurrent: (
          review: typeof Comparison.Type,
          expected: Snapshot,
          next: Snapshot,
          archive: typeof GitSettingsArchive.Type,
        ) => {
          const snapshot = load(project);
          if (
            !owns() ||
            configKey(expected.policy, expected.source.scope) !== scopeKey ||
            !snapshot ||
            !sameSnapshot(expected, snapshot) ||
            !expected.incoming ||
            !samePolicy(expected.policy, policy) ||
            !sameObservation(expected.incoming, observation) ||
            !closesTip(expected, next, archive) ||
            !sameReview(review, view) ||
            !sameReview(expected.incoming.review, view) ||
            !candidateMatches(view, expected.incoming.pin) ||
            !journalMatches(view)
          )
            return false;
          commit(project, next, archive);
          return true;
        },
      };
    };
  };
  const refresh = Effect.fnUntraced(function* (
    policy: typeof access,
    jwt: string = owner,
  ) {
    const prior = project.ledger;
    const actor = yield* signed(jwt, policy);
    const currentPolicy = yield* Schema.decodeEffect(Policy)(policy);
    const review = yield* coordinateSettingsChange(env.STORE, actor, {
      changeId: pin.changeId,
    });
    if (project.ledger !== prior || !owns() || !journalMatches(review))
      return yield* PlanError.make({ phase: "conflict" });
    if (prior.snapshot !== undefined) {
      const snapshot = load(project);
      if (
        !snapshot?.incoming ||
        !sameObservation(snapshot.incoming, observed) ||
        !samePolicy(snapshot.policy, currentPolicy)
      )
        return yield* PlanError.make({ phase: "conflict" });
      const updated = {
        ...snapshot,
        incoming: { ...snapshot.incoming, review },
      };
      commit(project, updated, settingsArchive(updated));
    }
    return {
      incoming: { ...incoming, review },
      writer: bind(review, currentPolicy, observed, true),
    };
  });
  const report = (which: "all" | "alternative") =>
    retire(which).pipe(
      Effect.map(({ review, policy }) => ({
        review,
        writer: bind(review, policy),
      })),
    );
  return {
    incoming,
    authenticated,
    authorToken,
    changeCandidate,
    decision,
    sync,
    loseArchive,
    advanceRef,
    locks,
    cleanup: report("all"),
    retireOther: report("alternative"),
    writer: bind(atMove),
    misboundWriter: (other: typeof GitSettingsObservation.Type) =>
      bind(atMove, originPolicy, structuredClone(other))(),
    refresh,
    tree: structuredClone(git.next),
  };
});

// Disposable fault-injection trials seed the pending snapshot explicitly.
// Shared stores always use the resumable project handle below.
const submitted = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  scenario: Scenario = "normal",
  priorTree?: GitTree,
  { retained = empty }: { readonly retained?: Archive } = {},
) {
  const project = yield* reserve(current, fixture(), retained);
  return yield* submitPatch(project, text, current, scenario, priorTree);
});

const openProject = Effect.fnUntraced(function* (
  storage: ReturnType<typeof fixture> = fixture(),
  current: Fixture = state,
  retained: Archive = empty,
) {
  const { snapshot, retained: archived } = yield* Schema.decodeUnknownEffect(
    GitSettingsLoad,
    strict,
  )({
    snapshot: current,
    retained: retained(),
  });
  if (snapshot.refGeneration && snapshot.head !== snapshot.acceptedHead)
    return yield* PlanError.make({ phase: "conflict" });
  const project = yield* reserve(snapshot, storage, () => archived);
  project.ledger = {
    ...project.ledger,
    snapshot: structuredClone(snapshot),
    tree: initialTree(snapshot),
  };
  const setPolicy = Effect.fnUntraced(function* (input: typeof Policy.Encoded) {
    const policy = yield* Schema.decodeEffect(Policy)(input);
    const snapshot = load(project);
    if (
      !project.owns() ||
      !snapshot ||
      !policy.changeScope ||
      configKey(policy, policy.changeScope) !== project.scopeKey
    )
      return yield* PlanError.make({ phase: "conflict" });
    project.operator.policy = structuredClone(policy);
    project.ledger = { ...project.ledger, snapshot: { ...snapshot, policy } };
  });
  const next = Effect.fnUntraced(function* (
    text: string,
    scenario: "normal" | "repeat-tip" | "addition" = "normal",
  ) {
    const prior = project.ledger;
    const snapshot = load(project);
    if (!project.owns() || !snapshot || !prior.tree)
      return yield* PlanError.make({ phase: "conflict" });
    const { authenticated, ...patch } = yield* submitPatch(
      project,
      text,
      snapshot,
      scenario,
      prior.tree,
    );
    yield* observeTree(project, prior, patch.tree, authenticated);
    return patch;
  });
  // Simulate loss of the local projection or of its whole backup pair.
  const restoreSnapshot = (
    snapshot: Snapshot,
    archived = project.ledger.archived,
    tree: GitTree | null = project.ledger.tree ?? null,
  ) => {
    project.ledger = structuredClone({
      snapshot,
      archived,
      tree: tree ?? undefined,
    });
  };
  return {
    ...projectReader(project),
    next,
    setPolicy,
    storage,
    restoreSnapshot,
    history: () => structuredClone(project.operator.history),
  };
});

const reviewed = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  retained: Archive = empty,
) {
  const project = yield* openProject(fixture(), current, retained);
  const first = yield* project.next(text);
  const durable = first.writer();
  yield* verifySettingsAcceptance(durable, request(first.authorToken));
  yield* first.cleanup;
  const { accepted } = yield* restart(durable);
  if (!accepted) return yield* Effect.die("Missing accepted receipt");
  return {
    accepted,
    retained: durable.retained,
    first,
    original: durable,
    project,
  };
});

export {
  access,
  recoveryPolicy,
  retain,
  advance,
  firstMove,
  gitMove,
  head,
  host,
  initialized,
  loseReply,
  openProject,
  prior,
  request,
  restart,
  reviewed,
  signed,
  source,
  state,
  submitted,
  yaml,
};
