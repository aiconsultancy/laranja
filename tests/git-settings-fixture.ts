import { expect } from "bun:test";

import { Effect, Schema } from "effect";

import { Policy } from "../src/hosts/access.ts";
import {
  changeReviewDigest,
  coordinateChange,
} from "../src/hosts/change-coordinator.ts";
import {
  GitSettingsObservation,
  GitSettingsReceipt,
  GitSettingsSnapshot,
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
import {
  EntryIdentity,
  PlanError,
  RepositoryPath,
  Revision,
  type Snapshot as GitSnapshot,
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
  policy: access,
  prior,
  locked: { guidance: false, warningHours: false },
  accepted: null,
  acceptedHead: null,
  rejected: [],
};
const initialized = { ...state, head, acceptedHead: head };
const request = (jwt = owner) =>
  new Request("https://example.com", {
    headers: { "Cf-Access-Jwt-Assertion": jwt },
  });
const samePolicy = Schema.toEquivalence(Policy);
const sameProposal = Schema.toEquivalence(SettingsPatch);
const sameObservation = Schema.toEquivalence(GitSettingsObservation);
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
const sameReview = Schema.toEquivalence(Comparison);
type Snapshot = typeof GitSettingsSnapshot.Type;
const host = (snapshot: unknown) => ({
  current: () => snapshot,
  verify: authorize,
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
type Fixture = Omit<typeof state, "accepted" | "acceptedHead" | "rejected"> & {
  acceptedHead: string | null;
  rejected: readonly string[];
  accepted: typeof GitSettingsReceipt.Type | null;
};
function target(current: Fixture) {
  if (!current.accepted) {
    if (current.head === base) return { changeId: "settings", revision: head };
    return { changeId: "repair", revision: "c".repeat(40) };
  }
  if (current.head === current.accepted.head)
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
  | "mode"
  | "unchanged"
  | "other-intake";
const config = RepositoryPath.make("laranja.yaml");
const readme = RepositoryPath.make("README.md");
const blob = (text: string, mode = "100644") => ({
  regular: true,
  entryIdentity: EntryIdentity.make(mode + " blob " + hash(text)),
});

// Model complete synthetic Git trees independently of the Change report.
function gitMove(
  current: Fixture,
  revision: string,
  text: string,
  scenario: Scenario,
  priorTree?: GitSnapshot,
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
  const before = new Map(priorTree?.files ?? [[readme, blob("Studio")]]);
  if (!priorTree && current.accepted)
    before.set(config, blob(current.accepted.yaml));
  if (scenario === "unchanged") before.set(config, blob(text));
  const after = new Map(before);
  const file = scenario === "wrong-file" ? text + "\n" : text;
  after.set(config, blob(file));
  if (scenario === "deletion") after.delete(readme);
  if (scenario === "mode") after.set(readme, blob("Studio", "100755"));
  if (scenario === "addition")
    after.set(RepositoryPath.make("other.txt"), blob("Other"));
  return {
    previous: { revision: previous, files: before },
    next: { revision: Revision.make(revision), files: after },
    file,
    parents,
  };
}

function onlySettings(previous: GitSnapshot, next: GitSnapshot) {
  const paths = new Set([...previous.files.keys(), ...next.files.keys()]);
  const changed = [...paths].filter(
    (path) =>
      previous.files.get(path)?.entryIdentity !==
      next.files.get(path)?.entryIdentity,
  );
  return changed.length === 1 && changed[0] === config;
}

const submitted = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
  scenario: Scenario = "normal",
  priorTree?: GitSnapshot,
) {
  const second = current.accepted !== null;
  const { changeId, revision } = target(current);
  const git = gitMove(current, revision, text, scenario, priorTree);
  const originPolicy = yield* Schema.decodeEffect(Policy)(current.policy);
  const authorToken = second
    ? yield* Effect.promise(() => sign("new-owner"))
    : owner;
  const author = yield* signed(authorToken, current.policy);
  const token = yield* Effect.promise(() =>
    sign(second ? "new-reviewer" : "reviewer"),
  );
  const reviewer = yield* signed(token, current.policy);
  const intake = yield* proposeSettings(
    host(current),
    request(authorToken),
    text,
  );
  // A second eligible Admin can submit the same bytes. Even a genuine
  // approval for that other patch cannot stand in for the retained intake.
  const proposed =
    scenario === "other-intake"
      ? yield* proposeSettings(
          host(current),
          request(yield* Effect.promise(() => sign("reporter"))),
          text,
        )
      : structuredClone(intake);
  const patch = yield* reviewSettingsPatch(
    host(current),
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
          revision,
          source: { ...source, ref: "refs/heads/" + proposal.changeId },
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
  const { env, values } = fixture();
  const validate = () => Effect.die("No preview receipt");
  // The source operator can report a patch proposed by another Admin.
  const reporter = second
    ? author
    : yield* signed(
        yield* Effect.promise(() => sign("reporter")),
        current.policy,
      );
  const pending = yield* coordinateChange(env.STORE, reporter, sync, validate);
  const key = [...values.keys()].find((key) => hash(key) === pending.streamId);
  if (!key) return yield* Effect.die("Missing Change journal");
  const journalMatches = (view: typeof Comparison.Type) => {
    const bytes = values.get(key);
    return (
      view.streamId === pending.streamId &&
      bytes !== undefined &&
      changeReviewDigest(author, bytes) === view.review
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
      next.files.get(config)?.entryIdentity !== blob(file).entryIdentity
    )
      return Effect.fail(PlanError.make({ phase: "tree" }));
    return Schema.decodeUnknownEffect(GitSettingsObservation)({
      source: current.source,
      base: previous.revision,
      head: next.revision,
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
  const approved = yield* coordinateChange(
    env.STORE,
    reviewer,
    decision,
    validate,
  );
  const { approval, approvalStatus, pin } = approved.candidates[0];
  if (
    !approval ||
    approvalStatus !== "current" ||
    pin.specification !== patch.digest
  )
    return yield* Effect.die("Missing signed approval for the patch");
  const observed = early ?? (yield* move(approved));
  const incoming = {
    ...structuredClone(observed),
    proposal: proposed,
    approvalSequence: approved.sequence,
    pin,
    review: approved,
  };
  // Capture an authenticated comparison, never a later version of its bytes.
  // At commit compare its digest directly to the live coordinator store.
  const bind = (comparison: typeof Comparison.Type, policy = originPolicy) => {
    const view = structuredClone(comparison);
    return (snapshot: unknown) => ({
      current: () => snapshot,
      verify: authorize,
      recordIfCurrent: (
        review: typeof Comparison.Type,
        expected: Snapshot,
        next: Snapshot,
      ) => {
        if (
          !Schema.is(GitSettingsSnapshot)(snapshot) ||
          !sameSnapshot(expected, snapshot) ||
          !expected.incoming ||
          !samePolicy(expected.policy, policy) ||
          !sameProposal(expected.incoming.proposal, intake) ||
          !sameObservation(expected.incoming, observed) ||
          !sameReview(review, view) ||
          !journalMatches(view)
        )
          return false;
        snapshot = next;
        return true;
      },
    });
  };
  const refresh = Effect.fnUntraced(function* (
    policy: typeof access,
    jwt: string = owner,
  ) {
    const actor = yield* signed(jwt, policy);
    const currentPolicy = yield* Schema.decodeEffect(Policy)(policy);
    const review = yield* coordinateChange(
      env.STORE,
      actor,
      { changeId: pin.changeId },
      validate,
    );
    return {
      incoming: { ...incoming, review },
      writer: bind(review, currentPolicy),
    };
  });
  const retire = (which: "all" | "alternative") =>
    Effect.gen(function* () {
      // Report candidate removal through the same authoritative coordinator.
      const deleted = yield* Schema.decodeEffect(SyncChange)({
        ...sync,
        expected: approved.sequence,
        change: {
          ...sync.change,
          candidates: sync.change.candidates.map((c) =>
            which === "alternative" && c.candidateId === pin.candidateId
              ? c
              : {
                  ...c,
                  available: false,
                  generation: c.generation + 1,
                },
          ),
        },
      });
      const latest = yield* coordinateChange(
        env.STORE,
        author,
        deleted,
        validate,
      );
      expect(latest.candidates[0].available).toBe(which === "alternative");
      expect(latest.candidates[0].approvalStatus).toBe(
        which === "all" ? "stale" : "current",
      );
      return { review: latest, writer: bind(latest) };
    });
  return {
    incoming,
    authorToken,
    cleanup: retire("all"),
    retireOther: retire("alternative"),
    writer: bind(approved),
    refresh,
    tree: git.next,
  };
});

const reviewed = Effect.fnUntraced(function* (
  text: string = yaml,
  current: Fixture = state,
) {
  const { incoming, authorToken, cleanup, writer } = yield* submitted(
    text,
    current,
  );
  const accepted = yield* verifySettingsAcceptance(
    writer({ ...current, head: incoming.head, incoming }),
    request(authorToken),
  );
  yield* cleanup;
  const codec = Schema.fromJsonString(GitSettingsReceipt);
  return yield* Schema.decodeEffect(codec)(
    yield* Schema.encodeEffect(codec)(accepted),
  );
});

export {
  access,
  head,
  host,
  initialized,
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
