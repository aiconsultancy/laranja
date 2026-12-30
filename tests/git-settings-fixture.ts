import { Clock, Effect, Option, Schema } from "effect";

import { changeAuthority, Policy, Principal } from "../src/hosts/access.ts";
import {
  changeReviewDigest,
  coordinateSettingsChange,
} from "../src/hosts/change-coordinator.ts";
import {
  GitSettingsArchive,
  type GitSettingsDecision,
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
  DecisionEvent,
  SyncChange,
} from "../src/hosts/hosted-change.ts";
import { hash } from "../src/hosts/import-site.ts";
import { configKey, GitConfigFence } from "../src/hosts/project-config.ts";
import {
  CandidatePin,
  PlanError,
  SourceAlias,
} from "../src/preview-plan/index.ts";
import {
  type Scenario,
  type GitTree,
  candidateRef,
  config,
  blob,
  initialTree,
  gitMove,
  onlySettings,
} from "./git-settings-tree.ts";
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
  confirmRead: (expected: Snapshot) => {
    const current = decodeLoad({ snapshot, retained: retained() });
    return (
      Option.isSome(current) && sameSnapshot(expected, current.value.snapshot)
    );
  },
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
// Inspect only the projection, including during simulated archive damage.
const localSnapshot = Effect.fnUntraced(function* (
  from: ReturnType<typeof host>,
) {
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

// A standalone coordinator uses a fixed policy. Project actors always
// compare against the independent operator record after sampling the clock.
const readPolicy = Schema.decodeUnknownOption(Policy);
const signed = Effect.fnUntraced(function* (
  jwt: string,
  policy: typeof Policy.Encoded = access,
  live: () => typeof Policy.Encoded | undefined = () => policy,
) {
  const expected = yield* Schema.decodeEffect(Policy)(policy);
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    expected,
  );
  const actor = yield* authorize(raw, request(jwt));
  return {
    ...actor,
    confirmPolicy: () => {
      const current = readPolicy(live());
      return Option.isSome(current) && samePolicy(expected, current.value);
    },
  };
});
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
// Full retained records keep the pre-decision observation even when a move
// is overtaken or closes without an acceptance. Never hand these to clients.
function evidence(
  archive: typeof GitSettingsArchive.Type,
  policy: Snapshot["policy"],
  locked: Snapshot["locked"],
  tree: GitTree | undefined,
  observed?: typeof GitSettingsObservation.Type,
  comparison?: typeof Comparison.Type,
) {
  return structuredClone({
    archive,
    policy,
    locked,
    tree,
    observed,
    comparison,
  });
}

const reserve = Effect.fnUntraced(function* (
  current: Fixture,
  storage: ReturnType<typeof fixture>,
  retained: Archive,
  tree: GitTree = initialTree(current),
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
  const reservation = storage.reserveKey(scopeKey, marker);
  if (!reservation) return yield* PlanError.make({ phase: "conflict" });
  const projected = () => values.get(scopeKey) === marker;
  // Independent operator custody. Recovery can replace the local pair,
  // never this archive or the live controls.
  const operator = {
    history: [evidence(initial, originPolicy, current.locked, tree)],
    policy: originPolicy,
    locked: structuredClone(current.locked),
  };
  const ledger: {
    snapshot: unknown;
    archived: ReturnType<Archive>;
    tree: GitTree | undefined;
  } = {
    tree: structuredClone(tree),
    snapshot: structuredClone(current),
    archived: structuredClone(initial),
  };
  return {
    env,
    values,
    scopeKey,
    owns: () => projected() && reservation.owns(),
    reserved: reservation.owns,
    ledger,
    operator,
    attempts: 0,
    projected,
    matchesJournal: reservation.matches,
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
  tree = project.ledger.tree,
  observed?: typeof GitSettingsObservation.Type,
  comparison?: typeof Comparison.Type,
) {
  const local = structuredClone({ snapshot, archived: archive, tree });
  const { history, policy, locked } = project.operator;
  history.push(evidence(archive, policy, locked, tree, observed, comparison));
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

const policyControl = (project: Project) =>
  Effect.fnUntraced(function* (input: typeof Policy.Encoded) {
    const policy = yield* Schema.decodeEffect(Policy)(input);
    const snapshot = load(project);
    if (
      !policy.changeScope ||
      configKey(policy, policy.changeScope) !== project.scopeKey
    )
      return yield* PlanError.make({ phase: "conflict" });
    project.operator.policy = structuredClone(policy);
    if (!snapshot) return;
    project.ledger = {
      ...project.ledger,
      snapshot: { ...snapshot, policy: structuredClone(policy) },
    };
  });

// An advanced sequence can belong to a fork. Keep the whole decision
// prefix, including the original approval event, across every refresh.
const sameEvents = Schema.toEquivalence(Schema.Array(DecisionEvent));
function continuesReview(
  tip: NonNullable<Snapshot["incoming"]>,
  next: typeof Comparison.Type,
) {
  const prior = tip.review;
  const { history } = next;
  if (
    !prior.history ||
    !history ||
    next.streamId !== tip.streamId ||
    next.sequence < prior.sequence ||
    (next.sequence === prior.sequence && next.review !== prior.review) ||
    !sameEvents(prior.history, history.slice(0, prior.history.length))
  )
    return false;

  let sequence = prior.sequence;
  for (const event of history.slice(prior.history.length)) {
    if (event.sequence <= sequence || event.sequence > next.sequence)
      return false;
    sequence = event.sequence;
  }
  const approval = history.findLast(
    (event) =>
      event.action === "approve" && event.candidateId === tip.pin.candidateId,
  );
  return (
    approval?.sequence === tip.approvalSequence &&
    approval.sequence <= tip.sequenceAtMove
  );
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
  evidence?: {
    observed: typeof GitSettingsObservation.Type;
    comparison: typeof Comparison.Type;
    current: () => boolean;
  },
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
  const current = evidence ? evidence.current() : project.owns();
  if (!current || project.ledger !== prior)
    return yield* PlanError.make({ phase: "conflict" });
  commit(
    project,
    moved,
    settingsArchive(moved),
    observed,
    evidence?.observed,
    evidence?.comparison,
  );
  return moved;
});

const submitPatch = Effect.fnUntraced(function* (
  project: Project,
  text: string,
  current: Fixture,
  scenario: Scenario,
  kind: "standalone" | "shared",
) {
  const { env, values, scopeKey, owns } = project;
  const prior = project.ledger;
  const reader = projectReader(project);
  const originPolicy = yield* Schema.decodeEffect(Policy)(current.policy);
  const substitute = Principal.make("user:new-owner");
  const replacement = changeAuthority(
    originPolicy,
    substitute,
  ).canApproveChange(substitute);
  // Failed attempts can leave a journal behind without advancing Git.
  const attempt = target(current, ++project.attempts);
  const id = attempt.changeId;
  const revision =
    scenario === "repeat-tip" ? "c".repeat(40) : attempt.revision;
  const changeId = scenario === "reuse-change" ? "settings" : id;
  const git = gitMove(current, revision, text, scenario, prior.tree);
  const authorToken = replacement
    ? yield* Effect.promise(() => sign("new-owner"))
    : owner;
  const author = yield* project.signed(authorToken);
  const reviewerName = ["new-reviewer", "reviewer", "reporter"].find((name) =>
    author.canApproveChange(Principal.make("user:" + name)),
  );
  if (!reviewerName) return yield* PlanError.make({ phase: "access" });
  const token = yield* Effect.promise(() => sign(reviewerName));
  const reviewer = yield* project.signed(token);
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
          source: {
            ...current.source,
            ref:
              "refs/heads/" + (scenario === "reuse-branch" ? "settings" : id),
          },
          revision: git.next.revision,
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
  const primary = candidateRef(sync, 0);
  const alternative = candidateRef(sync, 1);
  // The source operator can report a patch proposed by another Admin.
  const reporter =
    !replacement && author.canApproveChange(Principal.make("user:reporter"))
      ? yield* project.signed(yield* Effect.promise(() => sign("reporter")))
      : author;
  if (!owns() || project.ledger !== prior)
    return yield* PlanError.make({ phase: "conflict" });
  const pending = yield* coordinateSettingsChange(env.STORE, reporter, sync);
  const key = [...values.keys()].find((key) => hash(key) === pending.streamId);
  if (!key) return yield* Effect.die("Missing Change journal");
  // Complete every projection lookup before sampling session time. The
  // returned check uses only trusted storage and the exact prior ledger.
  const prepareReview = (
    ledger: Project["ledger"],
    view: typeof Comparison.Type,
  ) => {
    const bytes = values.get(key);
    if (
      view.streamId !== pending.streamId ||
      bytes === undefined ||
      changeReviewDigest(originPolicy, bytes) !== view.review ||
      !project.projected()
    )
      return undefined;
    return () =>
      project.matchesJournal(key, bytes) && project.ledger === ledger;
  };
  const move = Effect.fnUntraced(function* (view: typeof Comparison.Type) {
    const { parents, previous, next, file } = git;
    if (
      parents.length !== 1 ||
      parents[0] !== previous.revision ||
      previous.revision === next.revision ||
      !onlySettings(previous, next) ||
      next.entries.get(config) !== blob(file)
    )
      return yield* PlanError.make({ phase: "tree" });
    const row = view.candidates.find(
      (row) => row.pin.candidateId === candidate.candidateId,
    );
    if (!row)
      return yield* Effect.die("Missing candidate at the protected move");
    const event = view.history?.findLast(
      (entry) =>
        entry.action === "approve" && entry.candidateId === row.pin.candidateId,
    );
    const observed = yield* Schema.decodeUnknownEffect(GitSettingsObservation)({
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
    const authenticated =
      observed.approvalSequence === null
        ? undefined
        : {
            ...observed,
            approvalSequence: observed.approvalSequence,
            review: view,
          };
    // Persist the observation at the move. No later approval, lost reply
    // or standalone projection setup can supply or alter this evidence.
    const clock = yield* Clock.Clock;
    const moved = yield* observeTree(project, prior, next, authenticated, {
      observed,
      comparison: view,
      current: () => {
        const confirm = prepareReview(prior, view);
        return (
          author.sessionActiveAt(clock.currentTimeMillisUnsafe()) &&
          confirm?.() === true
        );
      },
    });
    if (kind === "shared" && authenticated && !moved.incoming)
      return yield* PlanError.make({ phase: "conflict" });
    return observed;
  });
  const early = scenario === "late-approval" ? yield* move(pending) : undefined;
  const beforeApproval = early ? project.ledger : prior;
  const decision = yield* Schema.decodeEffect(ChangeDecision)({
    action: "approve",
    expected: pending.sequence,
    review: pending.review,
    changeId: proposal.changeId,
    candidateId: candidate.candidateId,
    reason: "Checked the warning and guidance.",
  });
  if (!owns() || project.ledger !== beforeApproval)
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
  const candidateMatches = (
    view: typeof Comparison.Type,
    requested: typeof pin,
  ) =>
    view.candidates[0].available &&
    samePin(requested, view.candidates[0].pin) &&
    primary.matches(view);
  const retire = (which: "all" | "alternative") =>
    Effect.gen(function* () {
      const ledger = project.ledger;
      const policy = load(project)?.policy;
      if (!owns() || !policy)
        return yield* PlanError.make({ phase: "conflict" });
      const actor = yield* project.signed(authorToken);
      const view = yield* coordinateSettingsChange(env.STORE, actor, {
        changeId: pin.changeId,
      });
      const deleted = yield* Schema.decodeEffect(SyncChange)({
        ...sync,
        expected: view.sequence,
        change: {
          ...sync.change,
          candidates: sync.change.candidates.map((c) =>
            c.candidateId === pin.candidateId && which === "alternative"
              ? c
              : { ...c, available: false, generation: c.generation + 1 },
          ),
        },
      });
      const clock = yield* Clock.Clock;
      const confirm = prepareReview(ledger, view);
      if (
        !view.settings?.canReport ||
        actor.principal !== intake.author ||
        !actor.sessionActiveAt(clock.currentTimeMillisUnsafe())
      )
        return yield* Effect.fail(new Response(null, { status: 403 }));
      if (
        !confirm?.() ||
        !candidateMatches(view, pin) ||
        !alternative.matches(view) ||
        !alternative.removable()
      )
        return yield* PlanError.make({ phase: "conflict" });
      // Only a fully checked transition may delete the source. A lost
      // report after removal requires independent source reconciliation.
      if (which === "all") primary.remove();
      alternative.remove();
      const latest = yield* coordinateSettingsChange(env.STORE, actor, deleted);
      const confirmed = prepareReview(ledger, latest);
      if (
        !actor.sessionActiveAt(clock.currentTimeMillisUnsafe()) ||
        !confirmed?.() ||
        !primary.matches(latest) ||
        !alternative.matches(latest)
      )
        return yield* PlanError.make({ phase: "conflict" });
      return { review: latest, policy };
    });
  const atMove =
    scenario === "alternative-first"
      ? (yield* retire("alternative")).review
      : approved;
  const observed = early ?? (yield* move(atMove));
  // Build the submitted claim separately. A later approval or another
  // author cannot change the observation retained at the protected move.
  const incoming = {
    ...observed,
    proposal: proposed,
    approvalSequence: approved.sequence,
    pin,
    review: atMove,
  };
  let canSeed = kind === "standalone";
  const loseArchive = () => {
    project.ledger = { ...project.ledger, archived: null };
  };
  const locks = Effect.fnUntraced(function* (locked: Snapshot["locked"]) {
    const snapshot = load(project);
    project.operator.locked = structuredClone(locked);
    if (!snapshot) return;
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
  ) => {
    const view = structuredClone(comparison);
    return (initial?: unknown) => {
      if (initial !== undefined) {
        if (!canSeed) throw new Error("Settings snapshot already initialized");
        // Fault injection can replace only the local projection.
        project.ledger = {
          ...project.ledger,
          snapshot: structuredClone(initial),
        };
      }
      canSeed = false;
      return {
        ...reader,
        recordIfCurrent: (
          review: typeof Comparison.Type,
          expected: Snapshot,
          { next, archive, sessionActive }: GitSettingsDecision,
        ) => {
          const confirm = prepareReview(project.ledger, view);
          const snapshot = load(project);
          if (
            configKey(expected.policy, expected.source.scope) !== scopeKey ||
            !snapshot ||
            !sameSnapshot(expected, snapshot) ||
            !expected.incoming ||
            !samePolicy(expected.policy, policy) ||
            !sameObservation(expected.incoming, observation) ||
            !closesTip(expected, next, archive) ||
            !sameReview(review, view) ||
            !sameReview(expected.incoming.review, view) ||
            !sessionActive() ||
            !confirm?.() ||
            !candidateMatches(view, expected.incoming.pin)
          )
            return false;
          commit(project, next, archive);
          return true;
        },
      };
    };
  };
  const refresh = Effect.fnUntraced(function* (
    policy: typeof Policy.Encoded,
    jwt: string = owner,
  ) {
    const prior = project.ledger;
    const live = project.operator.policy;
    const requested = yield* Schema.decodeEffect(Policy)(policy);
    if (!samePolicy(requested, live))
      return yield* PlanError.make({ phase: "conflict" });
    const actor = yield* project.signed(jwt);
    const review = yield* coordinateSettingsChange(env.STORE, actor, {
      changeId: pin.changeId,
    });
    const clock = yield* Clock.Clock;
    const confirm = prepareReview(prior, review);
    const snapshot = load(project);
    if (
      !snapshot?.incoming ||
      !sameObservation(snapshot.incoming, observed) ||
      !samePolicy(snapshot.policy, live) ||
      !continuesReview(snapshot.incoming, review) ||
      !actor.sessionActiveAt(clock.currentTimeMillisUnsafe()) ||
      !confirm?.()
    )
      return yield* PlanError.make({ phase: "conflict" });
    const updated = {
      ...snapshot,
      incoming: { ...snapshot.incoming, review },
    };
    commit(project, updated, settingsArchive(updated));
    return {
      incoming: structuredClone(updated.incoming),
      writer: bind(review, live),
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
    incoming: structuredClone(incoming),
    authorToken,
    changeCandidate: primary.change,
    changeAlternative: alternative.change,
    decision,
    sync: structuredClone(sync),
    loseArchive,
    advanceRef,
    locks,
    cleanup: report("all"),
    retireOther: report("alternative"),
    history: () => structuredClone(project.operator.history),
    writer: bind(atMove),
    misboundWriter: (other: typeof GitSettingsObservation.Type) =>
      bind(atMove, originPolicy, structuredClone(other))(),
    refresh,
    tree: structuredClone(git.next),
  };
});

// Disposable trials can replace the local snapshot once for fault injection.
// Shared stores always use the resumable project handle below.
const submitted = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  scenario: Scenario = "normal",
  priorTree?: GitTree,
  { retained = empty }: { readonly retained?: Archive } = {},
) {
  const project = yield* reserve(current, fixture(), retained, priorTree);
  const patch = yield* submitPatch(
    project,
    text,
    current,
    scenario,
    "standalone",
  );
  return { ...patch, setPolicy: policyControl(project) };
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
  const next = Effect.fnUntraced(function* (
    text: string,
    scenario: "normal" | "repeat-tip" | "addition" | "late-approval" = "normal",
  ) {
    const prior = project.ledger;
    const snapshot = load(project);
    if (!project.owns() || project.ledger !== prior || !snapshot || !prior.tree)
      return yield* PlanError.make({ phase: "conflict" });
    return yield* submitPatch(project, text, snapshot, scenario, "shared");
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
    setPolicy: policyControl(project),
    signed: project.signed,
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
  const { accepted } = yield* localSnapshot(durable);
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
  continuesReview,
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
  localSnapshot,
  reviewed,
  signed,
  source,
  state,
  submitted,
  yaml,
};
