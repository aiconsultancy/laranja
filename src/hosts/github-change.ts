import { Effect, type Redacted, Schema } from "effect";

import {
  addCandidate,
  CandidateSelection,
  Change,
  ChangeScope,
  currentCandidatePin,
  currentSelection,
  PlanError,
  type ProposalRevision,
  refreshCandidate,
  Revision,
  SourceAlias,
  startChange,
} from "../preview-plan/index.ts";
import { exportGithubBundle } from "./artifacts-git.ts";
import { sha } from "./build.ts";
import {
  Alternative,
  recordChoice,
  type SelectAction,
} from "./change-selection.ts";
import { GithubApp } from "./github-app.ts";
import {
  GithubConnectedBranch,
  GithubConnection,
  GithubDeliveryHistory,
  verifyGithubPush,
} from "./github-connection.ts";

export const GithubBinding = Schema.Struct({
  scope: ChangeScope,
  connection: GithubConnection,
  baseBranch: GithubConnectedBranch,
});
type Binding = typeof GithubBinding.Type;
const BranchCandidate = Schema.Struct({
  ...Alternative.fields,
  branch: GithubConnectedBranch,
});
export const GithubPlan = Schema.Struct({
  base: Revision,
  candidates: Schema.NonEmptyArray(BranchCandidate).check(
    Schema.isMaxLength(8),
  ),
}).check(
  Schema.makeFilter(
    ({ candidates }) =>
      new Set(candidates.map((x) => x.candidateId)).size ===
        candidates.length &&
      new Set(candidates.map((x) => x.branch)).size === candidates.length,
  ),
);
export const GithubWorkspace = Schema.Struct({
  change: Change,
  history: GithubDeliveryHistory,
  activeSelection: Schema.NullOr(CandidateSelection),
  lastDelivery: Schema.NullOr(
    Schema.Literals(["ignored", "duplicate", "updated", "unchanged"]),
  ),
});
type Workspace = typeof GithubWorkspace.Type;
const invalid = () => PlanError.make({ phase: "github-connection" });
const stale = () => PlanError.make({ phase: "changed" });
const sameScope = Schema.toEquivalence(ChangeScope);
const sameCandidates = Schema.toEquivalence(Change.fields.candidates);
const sameSource = Schema.toEquivalence(SourceAlias);

// A provider alias identifies a branch within the operator's installation.
// Neither a delivery nor a saved receipt supplies the authority to read it.
function alias(
  { connection, scope, baseBranch }: Binding,
  branch: GithubConnectedBranch,
) {
  const { appId, installationId, accountId, repositoryId, repository } =
    connection;
  return Schema.decodeEffect(SourceAlias)({
    scope,
    provider: "github",
    connectionId: sha(
      [
        appId,
        installationId,
        accountId,
        repositoryId,
        repository,
        baseBranch,
      ].join("\0"),
    ),
    repositoryId: String(repositoryId),
    ref: "refs/heads/" + branch,
  }).pipe(Effect.mapError(invalid));
}

const read = Effect.fn("githubChange.read")(function* (
  binding: Binding,
  plan: typeof GithubPlan.Type,
) {
  const app = yield* GithubApp;
  const candidateBranches = plan.candidates.map((c) => c.branch);
  if (candidateBranches.includes(binding.baseBranch)) return yield* invalid();
  const state = yield* app.readCandidates({
    connection: binding.connection,
    baseBranch: binding.baseBranch,
    candidateBranches,
    pinnedBase: plan.base,
  });
  if (state.base !== plan.base) return yield* stale();
  return state.candidates;
});

export const connectGithub = Effect.fn("githubChange.connect")(function* (
  binding: Binding,
  proposal: typeof ProposalRevision.Type,
  plan: typeof GithubPlan.Type,
) {
  const revisions = yield* read(binding, plan);
  let change = startChange(binding.scope, proposal);
  for (const { branch, ...candidate } of plan.candidates) {
    const revision = revisions.get(branch);
    if (!revision) return yield* stale();
    change = yield* addCandidate(change, {
      ...candidate,
      base: plan.base,
      revision,
      source: yield* alias(binding, branch),
    });
  }
  return GithubWorkspace.make({
    change,
    history: [],
    activeSelection: null,
    lastDelivery: null,
  });
});

const checkedPlan = Effect.fn("githubChange.checkedPlan")(function* (
  binding: Binding,
  change: typeof Change.Type,
) {
  if (!sameScope(binding.scope, change.scope)) return yield* invalid();
  const base = change.candidates[0]?.base;
  if (!base || change.candidates.length > 8) return yield* invalid();
  const candidates = [];
  for (const candidate of change.candidates) {
    const { source, candidateId, contributor, specification, root } = candidate;
    if (!source || candidate.base !== base) return yield* invalid();
    const branch = yield* Schema.decodeEffect(GithubConnectedBranch)(
      source.ref.slice("refs/heads/".length),
    ).pipe(Effect.mapError(invalid));
    if (!sameSource(source, yield* alias(binding, branch)))
      return yield* invalid();
    candidates.push({ candidateId, contributor, specification, root, branch });
  }
  return yield* Schema.decodeUnknownEffect(GithubPlan)({
    base,
    candidates,
  }).pipe(Effect.mapError(invalid));
});

const snapshot = Effect.fn("githubChange.snapshot")(function* (
  binding: Binding,
  workspace: Workspace,
  plan: typeof GithubPlan.Type,
) {
  const revisions = yield* read(binding, plan);
  let { change } = workspace;
  for (const { candidateId, branch } of plan.candidates) {
    const pin = currentCandidatePin(change, candidateId);
    const revision = revisions.get(branch);
    if (!pin?.source || revision === undefined) return yield* invalid();
    change = yield* refreshCandidate(change, {
      pin,
      source: pin.source,
      revision,
    });
  }
  return GithubWorkspace.make({
    ...workspace,
    change,
    activeSelection: currentSelection(change),
    lastDelivery: null,
  });
});

export const refreshGithub = Effect.fn("githubChange.refresh")(function* (
  binding: Binding,
  workspace: Workspace,
) {
  const plan = yield* checkedPlan(binding, workspace.change);
  return yield* snapshot(binding, workspace, plan);
});

export const receiveGithub = Effect.fn("githubChange.receive")(function* (
  binding: Binding,
  workspace: Workspace,
  webhookSecret: Redacted.Redacted<string>,
  input: Parameters<typeof verifyGithubPush>[1],
) {
  const plan = yield* checkedPlan(binding, workspace.change);
  const { history, disposition } = yield* verifyGithubPush(
    {
      connection: binding.connection,
      branches: [binding.baseBranch, ...plan.candidates.map((c) => c.branch)],
      webhookSecret,
      history: workspace.history,
    },
    input,
  );
  if (disposition !== "hint")
    return GithubWorkspace.make({
      ...workspace,
      history,
      lastDelivery: disposition,
      activeSelection: currentSelection(workspace.change),
    });
  // Commit the deduplication marker only alongside a successful observation.
  const fresh = yield* snapshot(binding, workspace, plan);
  return GithubWorkspace.make({
    ...fresh,
    history,
    lastDelivery: sameCandidates(
      fresh.change.candidates,
      workspace.change.candidates,
    )
      ? "unchanged"
      : "updated",
  });
});

export const selectGithub = Effect.fn("githubChange.select")(function* (
  binding: Binding,
  workspace: Workspace,
  action: typeof SelectAction.Type,
  reviewedRevision: typeof Revision.Type,
) {
  const plan = yield* checkedPlan(binding, workspace.change);
  const candidate = plan.candidates.find((c) => c.candidateId === action[1]);
  const pin = currentCandidatePin(workspace.change, action[1]);
  if (
    !candidate ||
    !pin ||
    pin.revision !== reviewedRevision ||
    pin.revision === pin.base ||
    !workspace.change.candidates.some(
      (c) => c.candidateId === action[1] && c.available,
    )
  )
    return yield* stale();
  const before = yield* snapshot(binding, workspace, plan);
  if (!sameCandidates(before.change.candidates, workspace.change.candidates))
    return yield* stale();
  const app = yield* GithubApp;
  yield* app.withToken(binding.connection, (token) =>
    exportGithubBundle({
      repository: binding.connection.repository,
      branch: candidate.branch,
      token,
      base: pin.base,
      head: pin.revision,
      output: action[5],
    }),
  );
  const after = yield* snapshot(binding, workspace, plan);
  if (!sameCandidates(after.change.candidates, workspace.change.candidates))
    return yield* stale();
  const change = yield* recordChoice(after.change, pin, action);
  return GithubWorkspace.make({
    ...after,
    change,
    activeSelection: currentSelection(change),
  });
});
