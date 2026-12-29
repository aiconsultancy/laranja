import { expect } from "bun:test";

import { Effect, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  changeReviewDigest,
  coordinateSettingsChange,
} from "../src/hosts/change-coordinator.ts";
import { GitSettingsLoad } from "../src/hosts/git-settings-record.ts";
import {
  GitSettingsObservation,
  GitSettingsReceipt,
  GitSettingsSnapshot,
  observeSettingsMove,
  SettingsPatch,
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
const samePolicy = Schema.toEquivalence(Policy);
const sameProposal = Schema.toEquivalence(SettingsPatch);
const sameObservation = Schema.toEquivalence(GitSettingsObservation);
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
const sameReview = Schema.toEquivalence(Comparison);
const samePin = Schema.toEquivalence(CandidatePin);
const sameSource = Schema.toEquivalence(CandidatePin.fields.source);
type Snapshot = typeof GitSettingsSnapshot.Type;
type Archive = () => Snapshot["accepted"];
const empty: Archive = () => null;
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

const signed = (jwt: string, policy: typeof access = access) =>
  authorize(JSON.stringify(policy), request(jwt));
type Fixture = Omit<
  typeof state,
  "accepted" | "acceptedHead" | "rejected" | "settled"
> & {
  settled: readonly string[];
  acceptedHead: string | null;
  rejected: readonly string[];
  accepted: typeof GitSettingsReceipt.Type | null;
};
function target(current: Fixture) {
  if (!current.accepted) {
    if (current.head === base) return { changeId: "settings", revision: head };
    return { changeId: "repair", revision: "c".repeat(40) };
  }
  if (current.refGeneration === current.accepted.refGeneration)
    return { changeId: "restore", revision: "c".repeat(40) };
  return { changeId: "recover", revision: "d".repeat(40) };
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

// Model complete synthetic Git trees independently of the Change report.
function gitMove(
  current: Fixture,
  revision: string,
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
  const before = new Map<typeof RepositoryPath.Type, RootEntry>(
    priorTree?.entries ?? [
      [readme, blob("Studio")],
      [emptyPath, emptyTree],
    ],
  );
  if (!priorTree && current.accepted)
    before.set(config, blob(current.accepted.yaml));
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
  return {
    previous: { revision: previous, entries: before },
    next: { revision: Revision.make(revision), entries: after },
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

const submitted = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  scenario: Scenario = "normal",
  priorTree?: GitTree,
  {
    storage = fixture(),
    retained = empty,
  }: {
    readonly storage?: ReturnType<typeof fixture>;
    readonly retained?: Archive;
  } = {},
) {
  const second = current.accepted !== null;
  const { changeId: id, revision } =
    scenario === "repeat-tip"
      ? { changeId: "repeat", revision: "c".repeat(40) }
      : target(current);
  const changeId = scenario === "reuse-change" ? "settings" : id;
  const git = gitMove(current, revision, text, scenario, priorTree);
  const originPolicy = yield* Schema.decodeEffect(Policy)(current.policy);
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
  const owns = () => values.get(scopeKey) === marker;
  const reserved = yield* Effect.promise(() =>
    env.STORE.put(scopeKey, marker, { onlyIf: { etagDoesNotMatch: "*" } }),
  );
  if (!reserved) return yield* PlanError.make({ phase: "conflict" });
  const authorToken = second
    ? yield* Effect.promise(() => sign("new-owner"))
    : owner;
  const author = yield* signed(authorToken, current.policy);
  const token = yield* Effect.promise(() =>
    sign(second ? "new-reviewer" : "reviewer"),
  );
  const reviewer = yield* signed(token, current.policy);
  const intake = yield* proposeSettings(
    host(current, retained),
    request(authorToken),
    text,
  );
  // A second eligible Admin can submit the same bytes. Even a genuine
  // approval for that other patch cannot stand in for the retained intake.
  const proposed =
    scenario === "other-intake"
      ? yield* proposeSettings(
          host(current, retained),
          request(yield* Effect.promise(() => sign("reporter"))),
          text,
        )
      : structuredClone(intake);
  const patch = yield* reviewSettingsPatch(
    host(current, retained),
    request(token),
    proposed,
  );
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
          revision,
          source: { ...source, ref: "refs/heads/alternative" },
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
  const reporter = second
    ? author
    : yield* signed(
        yield* Effect.promise(() => sign("reporter")),
        current.policy,
      );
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
    return Schema.decodeUnknownEffect(GitSettingsObservation)({
      source: current.source,
      base: previous.revision,
      ...advance(current, next.revision),
      path: config,
      mode: "100644",
      yaml: file,
      streamId: view.streamId,
      sequenceAtMove: view.sequence,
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
  // Keep the intended pin independent of the snapshot being decided.
  const retainedPin = structuredClone(pin);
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
      samePin(requested, retainedPin) &&
      samePin(requested, row.pin) &&
      requested.generation === live.generation &&
      requested.revision === live.revision &&
      sameSource(requested.source, live.source)
    );
  }
  const retire = (
    which: "all" | "alternative",
    expected: typeof approved.sequence,
  ) =>
    Effect.gen(function* () {
      // Removal can occur before the coordinator sees it.
      if (which === "all" && live.available) changeCandidate(null);
      const deleted = yield* Schema.decodeEffect(SyncChange)({
        ...sync,
        expected,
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
      const latest = yield* coordinateSettingsChange(
        env.STORE,
        author,
        deleted,
      );
      expect(latest.candidates[0].available).toBe(which === "alternative");
      expect(latest.candidates[0].approvalStatus).toBe(
        which === "all" ? "stale" : "current",
      );
      return latest;
    });
  const atMove =
    scenario === "alternative-first"
      ? yield* retire("alternative", approved.sequence)
      : approved;
  const observed = early ?? (yield* move(atMove));
  const incoming = {
    ...structuredClone(observed),
    proposal: proposed,
    approvalSequence: approved.sequence,
    pin,
    review: atMove,
  };
  // Every binder for this scope reads one authoritative snapshot. Keep the
  // latest authenticated acceptance separately from the reloadable copy.
  let ledger: { snapshot: unknown; archived: Snapshot["accepted"] } = {
    snapshot: undefined,
    archived: structuredClone(retained()),
  };
  const loseArchive = () => {
    ledger = { ...ledger, archived: null };
  };
  const load = () => {
    const value = { snapshot: ledger.snapshot, retained: ledger.archived };
    return Schema.is(GitSettingsLoad)(value) ? value.snapshot : undefined;
  };
  const locks = Effect.fnUntraced(function* (locked: Snapshot["locked"]) {
    const snapshot = load();
    if (!snapshot) return yield* Effect.die("Missing snapshot");
    ledger = { ...ledger, snapshot: { ...snapshot, locked } };
  });
  const advanceRef = Effect.fnUntraced(function* (head: typeof Revision.Type) {
    const prior = ledger;
    const snapshot = load();
    if (!snapshot) return yield* Effect.die("Missing snapshot");
    const moved = yield* observeSettingsMove(snapshot, head);
    if (!owns() || ledger !== prior)
      return yield* PlanError.make({ phase: "conflict" });
    ledger = { ...prior, snapshot: moved };
  });
  // Capture an authenticated comparison, never a later version of its bytes.
  // At commit compare its digest directly to the live coordinator store.
  const bind = (comparison: typeof Comparison.Type, policy = originPolicy) => {
    const view = structuredClone(comparison);
    return (initial?: unknown) => {
      if (ledger.snapshot === undefined && initial !== undefined)
        ledger = { ...ledger, snapshot: structuredClone(initial) };
      return {
        current: () => (owns() ? structuredClone(ledger.snapshot) : undefined),
        retained: () => structuredClone(ledger.archived),
        verify: authorize,
        recordIfCurrent: (
          review: typeof Comparison.Type,
          expected: Snapshot,
          next: Snapshot,
        ) => {
          const snapshot = load();
          if (
            !owns() ||
            configKey(expected.policy, expected.source.scope) !== scopeKey ||
            !snapshot ||
            !sameSnapshot(expected, snapshot) ||
            !expected.incoming ||
            !samePolicy(expected.policy, policy) ||
            !sameProposal(expected.incoming.proposal, intake) ||
            !sameObservation(expected.incoming, observed) ||
            !sameReview(review, view) ||
            !candidateMatches(view, expected.incoming.pin) ||
            !journalMatches(view)
          )
            return false;
          ledger = {
            snapshot: structuredClone(next),
            archived:
              next.acceptedHead === expected.acceptedHead
                ? ledger.archived
                : structuredClone(next.accepted),
          };
          return true;
        },
      };
    };
  };
  const refresh = Effect.fnUntraced(function* (
    policy: typeof access,
    jwt: string = owner,
  ) {
    const prior = ledger;
    const actor = yield* signed(jwt, policy);
    const currentPolicy = yield* Schema.decodeEffect(Policy)(policy);
    const review = yield* coordinateSettingsChange(env.STORE, actor, {
      changeId: pin.changeId,
    });
    if (ledger !== prior || !owns() || !journalMatches(review))
      return yield* PlanError.make({ phase: "conflict" });
    if (prior.snapshot !== undefined) {
      const snapshot = load();
      if (
        !snapshot?.incoming ||
        !sameObservation(snapshot.incoming, observed) ||
        !samePolicy(snapshot.policy, currentPolicy)
      )
        return yield* PlanError.make({ phase: "conflict" });
      ledger = {
        ...prior,
        snapshot: {
          ...snapshot,
          incoming: { ...snapshot.incoming, review: structuredClone(review) },
        },
      };
    }
    return {
      incoming: { ...incoming, review },
      writer: bind(review, currentPolicy),
    };
  });
  const report = (which: "all" | "alternative") =>
    retire(which, atMove.sequence).pipe(
      Effect.map((review) => ({ review, writer: bind(review) })),
    );
  return {
    incoming,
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
    refresh,
    tree: git.next,
  };
});

const reviewed = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  retained: Archive = empty,
) {
  const { incoming, authorToken, cleanup, writer } = yield* submitted(
    text,
    current,
    "normal",
    undefined,
    { retained },
  );
  const durable = writer({
    ...current,
    ...advance(current, incoming.head),
    incoming,
  });
  yield* verifySettingsAcceptance(durable, request(authorToken));
  yield* cleanup;
  const { accepted } = yield* restart(durable);
  if (!accepted) return yield* Effect.die("Missing accepted receipt");
  return { accepted, retained: durable.retained };
});

export {
  access,
  recoveryPolicy,
  advance,
  firstMove,
  head,
  host,
  initialized,
  loseReply,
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
