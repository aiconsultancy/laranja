import { Clock, Effect, Result, Schema, Struct } from "effect";

import {
  CandidatePin,
  ChangeScope,
  PlanError,
  Revision,
  SourceAlias,
} from "../preview-plan/index.ts";
import { Policy, Principal, type verifier } from "./access.ts";
import { changeStreamId } from "./change-coordinator.ts";
import {
  GithubConnectedBranch,
  GithubRepositoryId,
} from "./github-connection.ts";
import {
  ChangeSequence,
  ChangeStreamId,
  Comparison,
  DecisionRecord,
} from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import { planPreferences, readPreferences } from "./project-config-file.ts";
import {
  ConfigApplyInput,
  ConfigPlanInput,
  prepareConfigPlan,
  ProjectConfig,
} from "./project-config.ts";

const strict = { onExcessProperty: "error" } as const;
const access = () => PlanError.make({ phase: "access" });
const conflict = () => PlanError.make({ phase: "conflict" });
const unavailable = () => PlanError.make({ phase: "store" });
const sameScope = Schema.toEquivalence(ChangeScope);
const sameSource = Schema.toEquivalence(SourceAlias);
const samePin = Schema.toEquivalence(CandidatePin);
const sameDecision = Schema.toEquivalence(DecisionRecord);
const evidence = () => PlanError.make({ phase: "evidence" });
const path = Schema.Literal("laranja.yaml");
const yaml = Schema.String.check(
  Schema.isMaxLength(65536),
  Schema.makeFilter(
    (s) => !/\p{Cs}/u.test(s) && new TextEncoder().encode(s).length <= 65536,
  ),
);

const values = ProjectConfig.mapFields(Struct.omit(["canEdit"]));

// A whole-file patch against a pinned parent. Never expose a gateway apply command.
export const SettingsPatch = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  acceptedHead: Schema.NullOr(Revision),
  afterRejection: Schema.NullOr(Revision),
  path,
  yaml,
  author: Principal,
  current: values,
  next: ConfigPlanInput,
  digest: ConfigApplyInput.fields.digest,
});
const locks = Schema.Struct({
  guidance: Schema.Boolean,
  warningHours: Schema.Boolean,
});
// Only bind a single-parent move from the previous protected tip after a
// complete tree comparison shows that only the regular settings file changed.
export const GitSettingsObservation = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  head: Revision,
  path,
  mode: Schema.Literal("100644"),
  yaml,
  streamId: ChangeStreamId,
  sequenceAtMove: ChangeSequence,
});
const incoming = Schema.Struct({
  ...GitSettingsObservation.fields,
  // Retain the authenticated proposal independently of the Change reporter.
  proposal: SettingsPatch,
  pin: CandidatePin,
  approvalSequence: ChangeSequence,
  review: Comparison,
});

// Retain the immutable Change comparison and field locks from acceptance.
// Never refresh this evidence from a branch that can be deleted or reused.
export const GitSettingsReceipt = Schema.Struct({
  ...incoming.fields,
  version: Schema.Literal(1),
  lockedAtAcceptance: locks,
});

// Only the trusted host supplies the owner, effective values at base, current
// protected ref and independently verified approval. Never parse these from Git.
export const GitSettingsSnapshot = Schema.Struct({
  owner: Schema.Literal("git"),
  policy: Policy,
  source: SourceAlias,
  base: Revision,
  prior: values,
  locked: locks,
  head: Revision,
  acceptedHead: Schema.NullOr(Revision),
  accepted: Schema.NullOr(GitSettingsReceipt),
  rejected: Schema.Array(Revision),
  incoming: Schema.optionalKey(incoming),
});
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
type Snapshot = typeof GitSettingsSnapshot.Type;
interface Host {
  readonly current: () => unknown;
  readonly verify: ReturnType<typeof verifier>;
}
interface AcceptanceHost extends Host {
  // Atomically compare settings, the signed intake and protected move, and
  // this comparison under the snapshot policy against current journal bytes.
  readonly recordIfCurrent: (
    review: typeof Comparison.Type,
    expected: Snapshot,
    next: Snapshot,
  ) => boolean;
}
const read = (host: Host) =>
  Effect.try({ try: () => host.current(), catch: unavailable }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(GitSettingsSnapshot, strict)),
    Effect.mapError(unavailable),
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
  const { policy, prior, source } = snapshot;
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
    policy,
  ).pipe(Effect.mapError(unavailable));
  const actor = yield* host.verify(raw, request).pipe(Effect.mapError(access));
  if (
    !actor.allowed("read") ||
    !actor.changeScope ||
    !sameScope(actor.changeScope, source.scope) ||
    !sameScope(prior.scope, source.scope)
  )
    return yield* access();
  if (!gitSource(source)) return yield* conflict();
  const confirm = Effect.gen(function* () {
    if (!sameSnapshot(snapshot, yield* read(host))) return yield* conflict();
    if (!actor.sessionActiveAt(yield* Clock.currentTimeMillis))
      return yield* access();
  });
  return { actor, snapshot, confirm };
});

type ReviewBase = Pick<
  Snapshot,
  "source" | "base" | "policy" | "prior" | "locked" | "acceptedHead"
> &
  Pick<typeof SettingsPatch.Type, "afterRejection">;

const inspect = Effect.fnUntraced(function* (
  review: ReviewBase,
  author: typeof Principal.Type,
  text: string,
) {
  const { source, base, policy, prior, locked } = review;
  const { acceptedHead, afterRejection } = review;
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

type Tip = typeof incoming.Type;
type Session = Effect.Success<ReturnType<typeof open>>;

function matchesChange(tip: Tip, snapshot: ReviewBase) {
  const { pin, review, source } = tip;
  return (
    sameSource(source, snapshot.source) &&
    sameScope(review.scope, source.scope) &&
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
    tip.streamId === changeStreamId(snapshot.policy, source.scope, pin.changeId)
  );
}

function approvedBy({ pin, review, approvalSequence, sequenceAtMove }: Tip) {
  const rows = review.candidates.filter(
    (row) => row.pin.candidateId === pin.candidateId,
  );
  const row = rows[0];
  if (
    rows.length !== 1 ||
    !row?.available ||
    !samePin(row.pin, pin) ||
    !row.approval ||
    row.approvalStatus !== "current"
  )
    return;
  const event = review.history?.findLast(
    (decision) =>
      decision.action === "approve" && decision.candidateId === pin.candidateId,
  );
  if (
    event?.sequence === approvalSequence &&
    event.sequence <= sequenceAtMove &&
    sequenceAtMove <= review.sequence &&
    event.generation === pin.generation &&
    event.revision === pin.revision &&
    sameDecision(event, row.approval)
  )
    return event.by;
  return undefined;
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
    tip.base !== tip.pin.base ||
    tip.head === tip.base ||
    tip.head !== tip.pin.revision
  )
    return yield* conflict();
  const by = approvedBy(tip);
  if (!by || by === tip.proposal.author) return yield* evidence();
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
  return { current, by };
});

const proposalBase = Effect.fnUntraced(function* ({ snapshot }: Session) {
  const tip = snapshot.accepted;
  if (
    snapshot.acceptedHead !== (tip?.head ?? null) ||
    (tip && snapshot.rejected.includes(tip.head))
  )
    return yield* unavailable();
  // Git supplies the actual parent of the next patch. Only an accepted
  // receipt supplies effective preferences, even after an unapproved move.
  const prior = tip
    ? (yield* verifyDecision(
        {
          ...snapshot,
          locked: tip.lockedAtAcceptance,
          acceptedHead: tip.proposal.acceptedHead,
          afterRejection: tip.proposal.afterRejection,
        },
        tip,
      )).current
    : snapshot.prior;
  return {
    ...snapshot,
    base: snapshot.head,
    prior,
    afterRejection: snapshot.rejected.at(-1) ?? null,
  };
});

const assess = Effect.fnUntraced(function* (
  { actor, snapshot }: Session,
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
    { ...current, base: tip.proposal.base },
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

// An authorised decision on an observed protected tip is final. A stale
// snapshot, expired caller or unavailable store cannot decide that tip.
export const verifySettingsAcceptance = Effect.fn("config.verifyGitAcceptance")(
  function* (host: AcceptanceHost, request: Request) {
    const session = yield* open(host, request);
    const { actor, snapshot } = session;
    const { incoming: tip, ...previous } = snapshot;
    if (!actor.canApproveChange(actor.principal)) return yield* access();
    if (
      !tip ||
      tip.head !== snapshot.head ||
      tip.head === snapshot.acceptedHead ||
      snapshot.rejected.includes(tip.head)
    )
      return yield* conflict();
    const current = yield* proposalBase(session);
    const result = yield* Effect.result(assess(session, current, tip));
    if (
      Result.isFailure(result) &&
      result.failure.phase !== "conflict" &&
      result.failure.phase !== "evidence"
    )
      return yield* result.failure;

    const next = Result.isFailure(result)
      ? { ...previous, rejected: [...snapshot.rejected, tip.head] }
      : {
          ...previous,
          accepted: result.success,
          acceptedHead: tip.head,
          base: tip.base,
          prior: tip.proposal.current,
        };
    const clock = yield* Clock.Clock;
    const refusal = yield* Effect.try({
      try: () => {
        if (!actor.sessionActiveAt(clock.currentTimeMillisUnsafe()))
          return access();
        if (host.recordIfCurrent(tip.review, snapshot, next) !== true)
          return conflict();
        return undefined;
      },
      catch: unavailable,
    });
    if (refusal) return yield* refusal;
    if (Result.isFailure(result)) return yield* result.failure;
    return result.success;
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

export const GitSettings = Schema.Struct({
  owner: Schema.Literal("git"),
  source: SourceAlias,
  head: Revision,
  effective: ProjectConfig,
});

// Read-only projection. Git alone accepts the patch. A branch move or a
// different merge commit requires a new review, even with identical YAML.
export const acceptedSettings = Effect.fn("config.acceptedGit")(function* (
  host: Host,
  request: Request,
) {
  const session = yield* open(host, request);
  const tip = session.snapshot.accepted;
  if (!tip || session.snapshot.incoming || session.snapshot.head !== tip.head)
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
