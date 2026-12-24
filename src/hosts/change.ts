import { Config, Console, Effect, Layer, Schema } from "effect";

import {
  addCandidate,
  CandidateId,
  CandidateInput,
  CandidateSelection,
  CandidateEvidence,
  Change,
  ChangeScope,
  startChange,
  currentCandidatePin,
  currentSelection,
  GitRef,
  PlanError,
  ProposalRevision,
  recordCandidateEvidence,
  refreshCandidate,
  Revision,
  selectCandidate,
  SourceAlias,
} from "../preview-plan/index.ts";
import {
  ArtifactsGitTransport,
  exportArtifactsBundle,
  pushArtifactsCandidate,
} from "./artifacts-git.ts";
import {
  ArtifactsClient,
  ArtifactsNamespace,
  ArtifactsRepository,
  ArtifactsRepositoryName,
} from "./artifacts.ts";
import { sha } from "./build.ts";
import { CleanupFailed } from "./change-signals.ts";
import { account } from "./cloud.ts";
import { agreement, readAgreement } from "./preview.ts";

const { contributor, specification, root } = CandidateInput.fields;
const Alternative = Schema.Struct({
  candidateId: CandidateId,
  contributor,
  specification,
  root,
});
export const NativePlan = Schema.Struct({
  scope: ChangeScope,
  repository: ArtifactsRepositoryName,
  base: Revision,
  candidates: Schema.NonEmptyArray(Alternative).check(Schema.isMaxLength(8)),
}).check(
  Schema.makeFilter(
    ({ candidates }) =>
      new Set(candidates.map((x) => x.candidateId)).size === candidates.length,
  ),
);

const Workspace = Schema.Struct({
  origin: ArtifactsRepository,
  forks: Schema.NonEmptyArray(ArtifactsRepository).check(Schema.isMaxLength(8)),
  change: Change,
  activeSelection: Schema.NullOr(CandidateSelection),
});
type Workspace = typeof Workspace.Type;
const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
const invalid = () => failed("arguments");
const stale = () => failed("changed");
const artifact = () => failed("artifacts");
const sameSource = Schema.toEquivalence(SourceAlias);

// Bind a repository to this Change without using the provider to name the Change.
function forkName(
  change: typeof Change.Type,
  candidate: typeof CandidateId.Type,
) {
  const key = [
    change.scope.organizationId,
    change.scope.projectId,
    change.changeId,
    candidate,
  ];
  return ArtifactsRepositoryName.make(
    "laranja-" + sha(key.join("\0")).slice(0, 32),
  );
}
function alias(scope: typeof ChangeScope.Type, repo: ArtifactsRepository) {
  return Schema.decodeEffect(SourceAlias)({
    scope,
    provider: "artifacts",
    connectionId: sha(repo.remote),
    repositoryId: repo.id,
    ref: GitRef.make("HEAD"),
  }).pipe(Effect.mapError(artifact));
}

export const openNative = Effect.fn("change.open")(function* (
  proposal: typeof ProposalRevision.Type,
  plan: typeof NativePlan.Type,
) {
  const client = yield* ArtifactsClient;
  const origin = yield* client.describe(plan.repository);
  let change: typeof Change.Type = startChange(plan.scope, proposal);
  const forks: ArtifactsRepository[] = [];
  for (const candidate of plan.candidates) {
    const name = forkName(change, candidate.candidateId);
    yield* Console.error("Opening " + candidate.candidateId + " in " + name);
    const repo = yield* client.fork(origin, name, plan.base);
    yield* Console.error("Created " + name + " (" + repo.id + ")");
    forks.push(repo);
    change = yield* addCandidate(change, {
      ...candidate,
      base: plan.base,
      revision: plan.base,
      source: yield* alias(plan.scope, repo),
    });
  }
  if ((yield* client.head(origin)) !== plan.base) return yield* stale();
  return yield* Schema.decodeUnknownEffect(Workspace)({
    origin,
    forks,
    change,
    activeSelection: null,
  }).pipe(Effect.mapError(artifact));
});

// Only the operator's own receipt is an input. An event triggers a fresh read,
// never an assertion about a fork's revision or the contributor's permissions.
export const refreshNative = Effect.fn("change.refresh")(function* (
  workspace: Workspace,
) {
  const client = yield* ArtifactsClient;
  const { origin, forks } = workspace;
  let { change } = workspace;
  const base = yield* client.head(origin);
  if (change.candidates.length !== forks.length) return yield* stale();
  for (const candidate of change.candidates) {
    const repo = forks.find(
      (f) => f.name === forkName(change, candidate.candidateId),
    );
    const pin = currentCandidatePin(change, candidate.candidateId);
    if (
      !repo ||
      !pin ||
      !candidate.source ||
      repo.id === origin.id ||
      candidate.base !== base
    )
      return yield* stale();
    const source = yield* alias(change.scope, repo);
    if (!sameSource(candidate.source, source)) return yield* stale();
    change = yield* refreshCandidate(change, {
      pin,
      source,
      revision: yield* client.head(repo),
    });
  }
  return { ...workspace, change, activeSelection: currentSelection(change) };
});

const actionable = Effect.fn("change.recheck")(function* (
  workspace: Workspace,
  id: typeof CandidateId.Type,
) {
  const current = yield* refreshNative(workspace);
  const repo = current.forks.find(
    (f) => f.name === forkName(current.change, id),
  );
  const pin = currentCandidatePin(current.change, id);
  const candidate = current.change.candidates.find((c) => c.candidateId === id);
  if (
    !pin ||
    !candidate?.available ||
    !repo ||
    current.change !== workspace.change
  )
    return yield* stale();
  return { repo, pin, candidate };
});

const Action = Schema.Union([
  Schema.Tuple([Schema.Literal("submit"), CandidateId, Revision]),
  Schema.Tuple([
    Schema.Literal("select"),
    CandidateId,
    CandidateSelection.fields.selectedBy,
    CandidateSelection.fields.reason,
    CandidateEvidence.fields.detail,
    Schema.NonEmptyString,
  ]),
]);

export const applyNative = Effect.fn("change.apply")(function* (
  workspace: Workspace,
  action: typeof Action.Type,
) {
  const { repo, pin, candidate } = yield* actionable(workspace, action[1]);
  const { revision, base } = candidate;
  if (action[0] === "select" && revision === base) return yield* stale();
  const client = yield* ArtifactsClient;
  // Do not lose the revocation error to a failed Git operation. A failed
  // acknowledgement requires inspection before anyone retries the write.
  yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const grant = yield* client.token(
        repo,
        action[0] === "submit" ? "write" : "read",
      );
      const request = { remote: repo.remote, token: grant.plaintext, base };
      const result = yield* Effect.exit(
        restore(
          Effect.gen(function* () {
            if (
              (yield* client.head(repo)) !== revision ||
              (yield* client.head(workspace.origin)) !== base
            )
              return yield* stale();
            if (action[0] === "submit") {
              yield* pushArtifactsCandidate({
                ...request,
                head: action[2],
                expected: revision,
                checkout: process.cwd(),
              });
            } else {
              yield* exportArtifactsBundle({
                ...request,
                head: revision,
                output: action[5],
              });
            }
          }),
        ),
      );
      // Signal interruption can skip the outer CLI error handler. Emit the
      // recovery reference inside the mask, before the pending interrupt.
      yield* client.revoke(grant.id).pipe(
        Effect.tapError(() =>
          Effect.gen(function* () {
            const markFailed = yield* CleanupFailed;
            yield* markFailed;
            yield* Console.error(
              "Token revocation unconfirmed. Verify grant " +
                grant.id +
                " on " +
                repo.name +
                " (" +
                repo.id +
                ") in Artifacts before retrying.",
            );
          }),
        ),
        Effect.mapError(() => failed("grant")),
      );
      yield* result;
    }),
  );
  const current = yield* refreshNative(workspace);
  if (action[0] === "submit") {
    if (currentCandidatePin(current.change, action[1])?.revision !== action[2])
      return yield* stale();
    return current;
  }
  if (current.change !== workspace.change) return yield* stale();
  const reviewed = yield* recordCandidateEvidence(current.change, {
    pin,
    kind: "outcome",
    detail: action[4],
    artifactDigest: null,
  });
  const change = yield* selectCandidate(reviewed, {
    pin,
    selectedBy: action[2],
    reason: action[3],
  });
  return { ...current, change, activeSelection: currentSelection(change) };
});

const execute = Effect.fn("change.execute")(function* (
  args: readonly string[],
) {
  const [command, path, ...rest] = args;
  if (!path) return yield* invalid();
  const parse = { onExcessProperty: "error" } as const;
  if (command === "open" && rest.length === 1 && rest[0]) {
    const proposal = yield* agreement(path);
    const plan = yield* Schema.decodeEffect(Schema.fromJsonString(NativePlan))(
      (yield* readAgreement(rest[0])).source,
      parse,
    ).pipe(Effect.mapError(invalid));
    const revision = yield* Schema.decodeEffect(ProposalRevision)(
      proposal,
    ).pipe(Effect.mapError(invalid));
    return yield* openNative(revision, plan);
  }
  const input = yield* readAgreement(path, 1024 * 1024);
  const workspace = yield* Schema.decodeEffect(
    Schema.fromJsonString(Workspace),
  )(input.source, parse).pipe(Effect.mapError(invalid));
  if (command === "refresh" && rest.length === 0)
    return yield* refreshNative(workspace);
  const action = yield* Schema.decodeUnknownEffect(Action)([
    command,
    ...rest,
  ]).pipe(Effect.mapError(invalid));
  return yield* applyNative(workspace, action);
});

export const changeCommand = Effect.fn("cli.change")(function* (
  args: readonly string[],
) {
  const config = yield* Config.all({
    accountId: Config.schema(account, "CLOUDFLARE_ACCOUNT_ID"),
    namespace: Config.schema(ArtifactsNamespace, "LARANJA_ARTIFACTS_NAMESPACE"),
    apiToken: Config.Redacted("CLOUDFLARE_API_TOKEN"),
  }).pipe(Effect.mapError(artifact));
  const result = yield* execute(args).pipe(
    Effect.provide(
      Layer.merge(ArtifactsClient.layer(config), ArtifactsGitTransport.layer),
    ),
    Effect.catchTags({
      ArtifactsError: (error) =>
        Console.error(
          error.operation +
            " · " +
            error.message +
            (error.repository
              ? " Inspect " +
                error.repository.name +
                " (" +
                error.repository.id +
                ")."
              : ""),
        ).pipe(Effect.andThen(artifact())),
      ChangeError: stale,
      ArtifactsGitError: () => failed("bundle"),
    }),
  );
  const line = yield* Schema.encodeEffect(Schema.fromJsonString(Workspace))(
    result,
  ).pipe(Effect.mapError(() => failed("output")));
  if (Buffer.byteLength(line) >= 1024 * 1024) return yield* failed("output");
  return yield* Console.log(line);
});
