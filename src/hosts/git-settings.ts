import { Clock, Effect, Result, Schema, Struct } from "effect";

import {
  ChangeScope,
  PlanError,
  type Revision,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Policy, Principal, type verifier, changeAuthority } from "./access.ts";
import {
  changeStreamId,
  settingsJournalMatches,
} from "./change-coordinator.ts";
import {
  operatorParents,
  checkpointParents,
  followsReport,
  SettingsMoveEvidence,
  rememberParent,
  matchesObservation,
  activeCandidate,
  matchesCandidate,
  type SettingsDecisionEvidence,
  type GitSettingsRecovery,
} from "./git-settings-history.ts";
import {
  type SettingsParents,
  approvalAtMove,
  consistentSettingsHistory,
  pendingSettingsMove,
  settingsScopesMatch,
  GitSettings,
  GitSettingsArchive,
  GitSettingsLoad,
  settingsArchive,
  GitSettingsReceipt,
  GitSettingsSnapshot,
  SettingsPatch,
} from "./git-settings-record.ts";
import {
  GithubConnectedBranch,
  GithubRepositoryId,
} from "./github-connection.ts";
import type { Comparison } from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import { planPreferences, readPreferences } from "./project-config-file.ts";
import { prepareConfigPlan, ProjectConfig } from "./project-config.ts";
export {
  continuesSettingsReview,
  settingsScopesMatch,
  GitSettings,
  GitSettingsArchive,
  GitSettingsLoad,
  settingsArchive,
  GitSettingsReceipt,
  GitSettingsSnapshot,
  SettingsPatch,
  GitSettingsObservation,
} from "./git-settings-record.ts";

const strict = { onExcessProperty: "error" } as const;
const access = () => PlanError.make({ phase: "access" });
const conflict = () => PlanError.make({ phase: "conflict" });
const unavailable = () => PlanError.make({ phase: "store" });
const sameScope = Schema.toEquivalence(ChangeScope);
const sameSource = Schema.toEquivalence(SourceAlias);
const evidence = () => PlanError.make({ phase: "evidence" });
const { current: values, yaml } = SettingsPatch.fields;
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
type Snapshot = typeof GitSettingsSnapshot.Type;
interface Host {
  // Check ownership, the exact protected tree, live policy and locks on every read.
  readonly current: () => unknown;
  // Require the local archive to match the operator's latest independent record.
  readonly retained: () => unknown;
  // After the session sample, compare directly against authoritative storage.
  // Never call a projection reader or suspend inside this check.
  readonly confirmRead: (expected: Snapshot) => boolean;
  readonly verify: ReturnType<typeof verifier>;
}
export interface GitSettingsDecision {
  readonly by: typeof Principal.Type;
  readonly next: Snapshot;
  readonly archive: ReturnType<typeof settingsArchive>;
  // Sample after all projection reads, immediately before the trusted fence.
  readonly sessionActive: () => boolean;
}
interface AcceptanceHost extends Host {
  // Fence ownership, refs and journal. Compare the snapshot and observation
  // against the independent archive, live locks, policy and comparison.
  // Under the same fence, commit the operator record before publishing
  // the local pair. If interrupted, stop reads until they agree again.
  readonly recordIfCurrent: (
    review: typeof Comparison.Type,
    expected: Snapshot,
    decision: GitSettingsDecision,
  ) => boolean;
}
const decodeLoad = Schema.decodeUnknownEffect(GitSettingsLoad, strict);
const read = (host: Host) =>
  Effect.try({
    try: () => ({ snapshot: host.current(), retained: host.retained() }),
    catch: unavailable,
  }).pipe(
    Effect.flatMap(decodeLoad),
    Effect.mapError(unavailable),
    Effect.map(({ snapshot }) => snapshot),
  );

const branch = Schema.is(GithubConnectedBranch);
function canonicalRef(ref: typeof SourceAlias.Type.ref) {
  return (
    ref.startsWith("refs/heads/") && branch(ref.slice("refs/heads/".length))
  );
}

// This rehearsal uses the hosted GitHub Change adapter. Its connection
// alias is a SHA-256 digest and its repository alias is a decimal GitHub ID.
function gitSource(source: typeof SourceAlias.Type) {
  const repository = Number(source.repositoryId);
  return (
    source.provider === "github" &&
    canonicalRef(source.ref) &&
    /^[a-f0-9]{64}$/.test(source.connectionId) &&
    Schema.is(GithubRepositoryId)(repository) &&
    String(repository) === source.repositoryId
  );
}

const open = Effect.fnUntraced(function* (host: Host, request: Request) {
  const snapshot = yield* read(host);
  const { policy, source } = snapshot;
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(unavailable));
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(access));
  if (
    !actor.allowed("read") ||
    !actor.changeScope ||
    !sameScope(actor.changeScope, source.scope) ||
    !settingsScopesMatch(snapshot)
  )
    return yield* access();
  if (!gitSource(source)) return yield* conflict();
  const confirm = Effect.gen(function* () {
    if (!sameSnapshot(snapshot, yield* read(host))) return yield* conflict();
    const clock = yield* Clock.Clock;
    const refusal = yield* Effect.try({
      try: () => {
        if (!actor.sessionActiveAt(clock.currentTimeMillisUnsafe()))
          return access();
        if (host.confirmRead(snapshot) !== true) return conflict();
        return undefined;
      },
      catch: unavailable,
    });
    if (refusal) return yield* refusal;
  });
  return { actor, snapshot, confirm };
});

type ReviewBase = Pick<
  Snapshot,
  "source" | "base" | "policy" | "prior" | "locked" | "acceptedHead"
> &
  Pick<typeof SettingsPatch.Type, "afterRejection" | "parentGeneration">;

const inspect = Effect.fnUntraced(function* (
  review: ReviewBase,
  author: typeof Principal.Type,
  text: string,
) {
  const { source, base, policy, prior, locked } = review;
  const { acceptedHead, afterRejection, parentGeneration } = review;
  const file = yield* readPreferences(text);
  if (
    (locked.guidance && prior.guidance !== file.guidance) ||
    (locked.warningHours && prior.warningHours !== file.warningHours)
  )
    return yield* access();
  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(SourceAlias),
  )(source).pipe(Effect.mapError(unavailable));
  const key =
    "git-preview-config/" +
    hash(
      [
        policy.issuer,
        policy.audience,
        encoded,
        base,
        parentGeneration,
        acceptedHead,
        afterRejection,
        locked.guidance,
        locked.warningHours,
        text,
      ].join("\0"),
    );
  const current = { ...prior, canEdit: true };
  const { apply } = yield* planPreferences(
    file,
    Effect.succeed(current),
    (input) =>
      prepareConfigPlan(key, author, current, input).pipe(
        Effect.mapError((e) => (e.status === 409 ? conflict() : unavailable())),
      ),
  );
  const { digest, ...next } = apply;
  return SettingsPatch.make({
    source,
    base,
    parentGeneration,
    acceptedHead,
    afterRejection,
    path: "laranja.yaml",
    yaml: text,
    author,
    current: prior,
    next,
    digest,
  });
});

type Tip = NonNullable<Snapshot["incoming"]>;
type Session = Effect.Success<ReturnType<typeof open>>;

function matchesCommit({ base, head, pin }: Tip) {
  return base === pin.base && head !== base && head === pin.revision;
}

function matchesChange(
  tip: Pick<Tip, "pin" | "source" | "streamId" | "review">,
  { policy, source }: Pick<ReviewBase, "policy" | "source">,
) {
  const { pin, review } = tip;
  return (
    sameSource(source, tip.source) &&
    sameScope(review.scope, source.scope) &&
    review.candidates.every(
      ({ pin }) =>
        sameScope(pin.scope, source.scope) &&
        (pin.source === null || sameScope(pin.source.scope, source.scope)),
    ) &&
    sameScope(pin.scope, source.scope) &&
    pin.source !== null &&
    canonicalRef(pin.source.ref) &&
    pin.source.ref !== source.ref &&
    sameSource(pin.source, { ...source, ref: pin.source.ref }) &&
    pin.root === "." &&
    pin.changeId === review.proposal.changeId &&
    pin.version === review.proposal.version &&
    pin.proposalDigest === review.proposalDigest &&
    tip.streamId === review.streamId &&
    tip.streamId ===
      changeStreamId(policy, source.scope, pin.changeId, "git-settings")
  );
}

const samePatch = Schema.toEquivalence(SettingsPatch);

// Verify one complete decision, including the exact candidate and event.
// Live grants are checked when accepting. Historical decisions carry no grant.
const verifyDecision = Effect.fnUntraced(function* (
  snapshot: ReviewBase,
  tip: Tip,
) {
  if (
    !matchesChange(tip, snapshot) ||
    tip.base !== snapshot.base ||
    tip.refGeneration !== snapshot.parentGeneration + 1 ||
    !matchesCommit(tip)
  )
    return yield* conflict();
  const approval = approvalAtMove(tip);
  if (!approval?.current || approval.by === tip.proposal.author)
    return yield* evidence();
  const checked = yield* inspect(snapshot, tip.proposal.author, tip.yaml).pipe(
    Effect.mapError((e) =>
      e.phase === "arguments" || e.phase === "access" ? evidence() : e,
    ),
  );
  if (
    !samePatch(checked, tip.proposal) ||
    checked.digest !== tip.pin.specification
  )
    return yield* conflict();
  const { expected, guidance, warningHours } = checked.next;
  const current = values.make({
    scope: tip.source.scope,
    origin: "project",
    revision: ProjectConfig.fields.revision.make(expected + 1),
    guidance,
    warningHours,
  });
  return { current, by: approval.by };
});

// A raw move has no authenticated observation and closes immediately.
// Otherwise validate the new proof under the same rules as history.
export const observeSettingsMove = Effect.fnUntraced(function* (
  snapshot: Snapshot,
  head: typeof Revision.Type,
  evidence: typeof SettingsMoveEvidence.Type | undefined,
  operator: GitSettingsRecovery,
) {
  const retained = yield* Effect.try({
    try: () => operator.history.at(-1)?.archive,
    catch: unavailable,
  });
  const { loaded, parents } = yield* verifiedHistory(
    { snapshot, retained },
    operator,
    "observe",
  );
  return yield* applyMove(loaded.snapshot, head, evidence, parents);
});

// No operator verification. The result is deliberately distinct from
// the trusted transition and is only suitable for a disposable trial.
export const simulateSettingsMove = Effect.fnUntraced(function* (
  snapshot: Snapshot,
  head: typeof Revision.Type,
  incoming: Tip | undefined,
) {
  const simulated = yield* advanceMove(
    snapshot,
    head,
    incoming,
    checkpointParents(settingsArchive(snapshot)),
  );
  return { simulated };
});

const advanceMove = Effect.fnUntraced(function* (
  snapshot: Snapshot,
  head: typeof Revision.Type,
  incoming: Tip | undefined,
  parents: SettingsParents,
) {
  if (snapshot.refGeneration === Number.MAX_SAFE_INTEGER)
    return yield* unavailable();
  const base = yield* proposalBase({ snapshot }, parents).pipe(
    Effect.mapError(unavailable),
  );
  if (head === snapshot.head) return snapshot;
  const { incoming: previous, ...current } = snapshot;
  const settled = previous
    ? [...snapshot.settled, previous.head]
    : snapshot.settled;
  const moved = {
    ...current,
    head,
    settled,
    refGeneration: GitSettingsSnapshot.fields.refGeneration.make(
      snapshot.refGeneration + 1,
    ),
  };
  if (
    incoming &&
    consistentSettingsHistory({ ...moved, incoming }, parents) &&
    incoming.base === snapshot.head &&
    incoming.review.sequence === incoming.sequenceAtMove &&
    activeCandidate(incoming.review, incoming.pin) &&
    matchesPending(incoming, base)
  )
    return { ...moved, incoming };
  return { ...moved, settled: [...settled, head] };
});

const proposalBase = Effect.fnUntraced(function* (
  { snapshot }: Pick<Session, "snapshot">,
  parents?: SettingsParents,
) {
  const tip = snapshot.accepted;
  if (!consistentSettingsHistory(snapshot, parents))
    return yield* unavailable();
  // Git supplies the actual parent of the next patch. Only an accepted
  // receipt supplies effective preferences, even after an unapproved move.
  const prior = tip
    ? (yield* verifyDecision(
        {
          ...snapshot,
          locked: tip.lockedAtAcceptance,
          parentGeneration: tip.proposal.parentGeneration,
          acceptedHead: tip.proposal.acceptedHead,
          afterRejection: tip.proposal.afterRejection,
        },
        tip,
      )).current
    : snapshot.prior;
  return {
    ...snapshot,
    base: snapshot.head,
    parentGeneration: snapshot.refGeneration,
    prior,
    afterRejection: snapshot.rejected.at(-1) ?? null,
  };
});

// Preserve the observed intake even when a different patch was approved.
// Only the decision checks its digest, live grants and current field locks.
const sameValues = Schema.toEquivalence(values);
function matchesPending(tip: Tip, current: ReviewBase) {
  const { proposal } = tip;
  return (
    matchesChange(tip, current) &&
    matchesCommit(tip) &&
    approvalAtMove(tip) !== undefined &&
    sameSource(proposal.source, current.source) &&
    sameValues(proposal.current, current.prior) &&
    proposal.base === tip.base &&
    proposal.parentGeneration + 1 === tip.refGeneration &&
    proposal.acceptedHead === current.acceptedHead &&
    proposal.afterRejection === current.afterRejection
  );
}

// A matching snapshot and archive can still name an unusable source or
// decision history. Check the same evidence needed for the next proposal
// before the host claims ownership. This cannot authenticate either input.
const validateSnapshot = Effect.fnUntraced(function* (
  input: unknown,
  purpose: "reserve" | "observe",
) {
  const loaded = yield* decodeLoad(input).pipe(Effect.mapError(unavailable));
  const { snapshot } = loaded;
  if (!settingsScopesMatch(snapshot) || !gitSource(snapshot.source))
    return yield* conflict();
  const current = yield* proposalBase(loaded);
  if (snapshot.incoming && !matchesPending(snapshot.incoming, current))
    return yield* unavailable();
  if (
    purpose === "reserve" &&
    current.prior.revision === Number.MAX_SAFE_INTEGER
  )
    return yield* conflict();
  return loaded;
});
export const checkSettingsSeed = Effect.fn("config.checkGitSeed")(
  (input: unknown) => validateSnapshot(input, "reserve"),
);

interface DecisionContext {
  readonly actor: Pick<Session["actor"], "canApproveChange">;
  readonly snapshot: Snapshot;
}

const assess = Effect.fnUntraced(function* (
  { actor, snapshot }: DecisionContext,
  current: ReviewBase,
  tip: Tip,
) {
  if (
    tip.streamId === snapshot.accepted?.streamId ||
    tip.pin.source?.ref === snapshot.accepted?.pin.source?.ref
  )
    return yield* conflict();
  // The independently observed Git parent must match the authenticated
  // proposal, reviewed candidate and digest, including during recovery.
  const { by } = yield* verifyDecision(
    {
      ...current,
      base: tip.proposal.base,
      parentGeneration: tip.proposal.parentGeneration,
    },
    tip,
  );
  if (
    !actor.canApproveChange(by) ||
    !actor.canApproveChange(tip.proposal.author)
  )
    return yield* evidence();
  return GitSettingsReceipt.make({
    ...tip,
    version: 1,
    lockedAtAcceptance: snapshot.locked,
  });
});

// Use exactly the live decision rules when checking a prior closure.
// Replaying a receipt never authenticates the caller or grants a write.
const decide = Effect.fnUntraced(function* (
  session: DecisionContext,
  tip: Tip,
) {
  const { snapshot } = session;
  const { incoming: _, ...previous } = snapshot;
  const current = yield* proposalBase(session);
  const result = yield* Effect.result(assess(session, current, tip));
  if (
    Result.isFailure(result) &&
    result.failure.phase !== "conflict" &&
    result.failure.phase !== "evidence"
  )
    return yield* result.failure;

  const settled = { ...previous, settled: [...previous.settled, tip.head] };
  const next = Result.isFailure(result)
    ? { ...settled, rejected: [...snapshot.rejected, tip.head] }
    : {
        ...settled,
        accepted: result.success,
        acceptedHead: tip.head,
        base: tip.base,
        prior: tip.proposal.current,
      };
  const archive = settingsArchive(next);
  return { next, archive, result };
});

const sameArchive = Schema.toEquivalence(GitSettingsArchive);
const liveControls = Schema.Struct({
  policy: Policy,
  locked: GitSettingsSnapshot.fields.locked,
});
const sameControls = Schema.toEquivalence(liveControls);

type RecoveryEntry = GitSettingsRecovery["history"][number];

// The recorder samples the selected candidate, decision principal and
// journal under one fence. Historical evidence must pass the same checks.
export function matchesDecisionEvidence(
  snapshot: Snapshot,
  tip: Tip,
  proof: typeof SettingsDecisionEvidence.Type,
) {
  return (
    matchesCandidate(tip.review, tip.pin, proof.candidate) &&
    changeAuthority(snapshot.policy, proof.by).canApproveChange(proof.by) &&
    settingsJournalMatches(snapshot.policy, proof.bytes, tip.review, proof)
  );
}

const decodeMove = Schema.decodeUnknownEffect(SettingsMoveEvidence, strict);
const applyMove = Effect.fnUntraced(function* (
  snapshot: Snapshot,
  head: Snapshot["head"],
  evidence: unknown,
  parents: SettingsParents,
) {
  if (evidence === undefined)
    return yield* advanceMove(snapshot, head, undefined, parents);
  const proof = yield* decodeMove(evidence).pipe(Effect.mapError(unavailable));
  const { observed, comparison, journalAtMove, candidateAtMove } = proof;
  if (
    !followsReport(proof) ||
    !matchesChange({ ...observed, review: comparison }, snapshot) ||
    !settingsJournalMatches(snapshot.policy, journalAtMove, comparison)
  )
    return yield* unavailable();
  const incoming =
    observed.approvalSequence !== null &&
    matchesCandidate(comparison, observed.pin, candidateAtMove)
      ? {
          ...observed,
          approvalSequence: observed.approvalSequence,
          review: comparison,
        }
      : undefined;
  const moved = yield* advanceMove(snapshot, head, incoming, parents);
  if (
    observed.base !== snapshot.head ||
    head === snapshot.head ||
    !matchesObservation(moved, observed, comparison)
  )
    return yield* unavailable();
  return moved;
});

const replayMove = Effect.fnUntraced(function* (
  previous: Snapshot,
  entry: RecoveryEntry,
  parents: Map<Snapshot["head"], Snapshot["head"]>,
) {
  const { observed, comparison, journalAtMove, candidateAtMove, archive } =
    entry;
  const proof =
    observed === undefined
      ? undefined
      : { observed, comparison, journalAtMove, candidateAtMove };
  const expected = yield* applyMove(previous, archive.head, proof, parents);
  if (
    !sameArchive(settingsArchive(expected), archive) ||
    !rememberParent(parents, previous, entry)
  )
    return yield* unavailable();
});

const replayUpdate = Effect.fnUntraced(function* (
  previous: Snapshot,
  entry: RecoveryEntry,
) {
  const { archive, refresh, decision } = entry;
  if (
    refresh &&
    (!archive.incoming ||
      !settingsJournalMatches(
        previous.policy,
        refresh.bytes,
        archive.incoming.review,
        refresh,
      ))
  )
    return yield* unavailable();
  if (!decision) return;
  const tip = previous.incoming;
  if (!tip || !matchesDecisionEvidence(previous, tip, decision))
    return yield* unavailable();
  const expected = yield* decide(
    {
      actor: changeAuthority(previous.policy, decision.by),
      snapshot: previous,
    },
    tip,
  );
  if (!sameArchive(expected.archive, archive)) return yield* unavailable();
});

// Rebuild each state under its recorded controls. Check the original
// move, every refresh and each closure, including superseded decisions.
const replay = Effect.fnUntraced(function* ({ history }: GitSettingsRecovery) {
  // A later observation cannot change the eligibility of an earlier move.
  const parents = new Map<Snapshot["head"], Snapshot["head"]>();
  let prior: Snapshot | undefined;
  for (const entry of history) {
    const { archive, policy, locked, observed, journalAtMove } = entry;
    const facts = Struct.omit(archive, ["version", "issuer", "audience"]);
    const { snapshot } = yield* validateSnapshot(
      {
        snapshot: { owner: "git", ...facts, policy, locked },
        retained: archive,
      },
      "observe",
    );
    if (
      !observed &&
      (journalAtMove !== undefined || entry.candidateAtMove !== undefined)
    )
      return yield* unavailable();
    if (prior) {
      const current = {
        ...prior,
        policy: snapshot.policy,
        locked: snapshot.locked,
      };
      if (snapshot.refGeneration !== prior.refGeneration)
        yield* replayMove(current, entry, parents);
      else yield* replayUpdate(current, entry);
    }
    prior = snapshot;
  }
});

// A live observation and an import need the same generation-zero history
// and independent controls. Replay uses only pure transitions.
const verifiedHistory = Effect.fnUntraced(function* (
  input: unknown,
  operator: GitSettingsRecovery,
  purpose: "reserve" | "observe",
) {
  const loaded = yield* validateSnapshot(input, purpose);
  const parents = yield* Effect.try({
    try: () => operatorParents(loaded.snapshot, operator),
    catch: unavailable,
  });
  if (!parents || operator.reservation.refGeneration !== 0)
    return yield* unavailable();
  const live = yield* Schema.decodeEffect(
    liveControls,
    strict,
  )(operator.live).pipe(Effect.mapError(unavailable));
  if (
    !sameControls(live, loaded.snapshot) ||
    !consistentSettingsHistory(loaded.snapshot, parents)
  )
    return yield* unavailable();
  yield* replay(operator).pipe(Effect.mapError(unavailable));
  return { loaded, parents };
});

export const reconcileSettingsSeed = Effect.fn("config.reconcileGitSeed")(
  function* (input: unknown, operator: GitSettingsRecovery) {
    return (yield* verifiedHistory(input, operator, "reserve")).loaded;
  },
);

// An authorised decision on an observed protected tip is final. A stale
// snapshot, expired caller or unavailable store cannot decide that tip.
export const verifySettingsAcceptance = Effect.fn("config.verifyGitAcceptance")(
  function* (host: AcceptanceHost, request: Request) {
    const session = yield* open(host, request);
    const { actor, snapshot } = session;
    const tip = snapshot.incoming;
    if (!actor.canApproveChange(actor.principal)) return yield* access();
    if (!tip || !pendingSettingsMove(snapshot, tip)) return yield* conflict();
    const { next, archive, result } = yield* decide(session, tip);
    const clock = yield* Clock.Clock;
    const refusal = yield* Effect.try({
      try: () => {
        const active = () =>
          actor.sessionActiveAt(clock.currentTimeMillisUnsafe());
        if (!active()) return access();
        let checked = false;
        let expired = false;
        const sessionActive = () => {
          checked = true;
          expired ||= !active();
          return !expired;
        };
        const decision = { next, archive, sessionActive, by: actor.principal };
        if (host.recordIfCurrent(tip.review, snapshot, decision) !== true)
          return expired ? access() : conflict();
        if (!checked || expired) return unavailable();
        return undefined;
      },
      catch: unavailable,
    });
    if (refusal) return yield* refusal;
    if (Result.isFailure(result)) return yield* result.failure;
    // The host may keep the decision by reference. Never expose its receipt
    // or nested approval records to the caller.
    return structuredClone(result.success);
  },
);

export const proposeSettings = Effect.fn("config.proposeGit")(function* (
  host: Host,
  request: Request,
  input: unknown,
) {
  const session = yield* open(host, request);
  const { actor, confirm } = session;
  if (!actor.canApproveChange(actor.principal)) return yield* access();
  const text = yield* Schema.decodeUnknownEffect(yaml)(input).pipe(
    Effect.mapError(() => PlanError.make({ phase: "arguments" })),
  );
  const current = yield* proposalBase(session);
  const patch = yield* inspect(current, actor.principal, text);
  yield* confirm;
  return patch;
});

// Reproduce a proposed diff under the reviewer's grant. This check neither
// authenticates the proposed attribution nor records an approval.
export const reviewSettingsPatch = Effect.fn("config.reviewGit")(function* (
  host: Host,
  request: Request,
  input: unknown,
) {
  const session = yield* open(host, request);
  const { actor } = session;
  const patch = yield* Schema.decodeUnknownEffect(
    SettingsPatch,
    strict,
  )(input).pipe(Effect.mapError(() => PlanError.make({ phase: "arguments" })));
  if (
    actor.principal === patch.author ||
    !actor.canApproveChange(actor.principal) ||
    !actor.canApproveChange(patch.author)
  )
    return yield* access();
  const current = yield* proposalBase(session);
  const checked = yield* inspect(current, patch.author, patch.yaml);
  if (!samePatch(checked, patch)) return yield* conflict();
  yield* session.confirm;
  return checked;
});

// Read-only projection. Git alone accepts the patch. A branch move or a
// different merge commit requires a new review, even with identical YAML.
export const acceptedSettings = Effect.fn("config.acceptedGit")(function* (
  host: Host,
  request: Request,
) {
  const session = yield* open(host, request);
  const { accepted: tip, incoming, head, refGeneration } = session.snapshot;
  if (
    !tip ||
    incoming ||
    head !== tip.head ||
    refGeneration !== tip.refGeneration
  )
    return yield* conflict();
  const { prior: current } = yield* proposalBase(session);
  yield* session.confirm;
  return GitSettings.make({
    owner: "git",
    source: tip.source,
    head: tip.head,
    effective: ProjectConfig.make({ ...current, canEdit: false }),
  });
});
