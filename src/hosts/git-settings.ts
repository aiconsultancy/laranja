import { Clock, Effect, Schema, Struct } from "effect";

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
  path,
  yaml,
  author: Principal,
  current: values,
  next: ConfigPlanInput,
  digest: ConfigApplyInput.fields.digest,
});
const accepted = Schema.Struct({
  source: SourceAlias,
  base: Revision,
  head: Revision,
  author: Principal,
  path,
  mode: Schema.Literal("100644"),
  yaml,
  streamId: ChangeStreamId,
  pin: CandidatePin,
  approvalSequence: ChangeSequence,
  review: Comparison,
});

// Only the trusted host supplies the owner, effective values at base, current
// protected ref and independently verified approval. Never parse these from Git.
export const GitSettingsSnapshot = Schema.Struct({
  owner: Schema.Literal("git"),
  policy: Policy,
  source: SourceAlias,
  base: Revision,
  prior: values,
  locked: Schema.Struct({
    guidance: Schema.Boolean,
    warningHours: Schema.Boolean,
  }),
  accepted: Schema.NullOr(accepted),
});
const sameSnapshot = Schema.toEquivalence(GitSettingsSnapshot);
type Snapshot = typeof GitSettingsSnapshot.Type;
interface Host {
  readonly current: () => unknown;
  readonly verify: ReturnType<typeof verifier>;
}
const read = (host: Host) =>
  Effect.try({ try: () => host.current(), catch: unavailable }).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(GitSettingsSnapshot, strict)),
    Effect.mapError(unavailable),
  );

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
  const confirm = Effect.gen(function* () {
    if (!sameSnapshot(snapshot, yield* read(host))) return yield* conflict();
    if (!actor.sessionActiveAt(yield* Clock.currentTimeMillis))
      return yield* access();
  });
  return { actor, snapshot, confirm };
});

const inspect = Effect.fnUntraced(function* (
  { source, base, policy, prior, locked }: Snapshot,
  author: typeof Principal.Type,
  text: string,
) {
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
    path: "laranja.yaml",
    yaml: text,
    author,
    current: prior,
    next,
    digest,
  });
});

type Tip = typeof accepted.Type;
type Session = Effect.Success<ReturnType<typeof open>>;

function matchesChange(tip: Tip, snapshot: Snapshot) {
  const { pin, review, source } = tip;
  return (
    sameSource(source, snapshot.source) &&
    sameScope(review.scope, source.scope) &&
    sameScope(pin.scope, source.scope) &&
    pin.source !== null &&
    sameSource(pin.source, { ...source, ref: pin.source.ref }) &&
    pin.root === "." &&
    pin.changeId === review.proposal.changeId &&
    pin.version === review.proposal.version &&
    pin.proposalDigest === review.proposalDigest &&
    tip.streamId === review.streamId &&
    tip.streamId === changeStreamId(snapshot.policy, source.scope, pin.changeId)
  );
}

function approvedBy({ pin, review, approvalSequence, author }: Tip) {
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
    event.reportedBy === author &&
    event.sequence <= review.sequence &&
    event.generation === pin.generation &&
    event.revision === pin.revision &&
    sameDecision(event, row.approval)
  )
    return event.by;
  return undefined;
}

// Use the current signed Change comparison, never a detached approval or
// digest. The protected tip must identify that exact candidate and event.
const effective = Effect.fnUntraced(function* (
  { actor, snapshot }: Session,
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
  if (
    !by ||
    by === tip.author ||
    !actor.canApproveChange(by) ||
    !actor.canApproveChange(tip.author)
  )
    return yield* evidence();
  const checked = yield* inspect(snapshot, tip.author, tip.yaml).pipe(
    Effect.mapError((e) =>
      e.phase === "arguments" || e.phase === "access" ? evidence() : e,
    ),
  );
  if (checked.digest !== tip.pin.specification) return yield* conflict();
  const { expected, guidance, warningHours } = checked.next;
  return values.make({
    scope: tip.source.scope,
    origin: "project",
    revision: ProjectConfig.fields.revision.make(expected + 1),
    guidance,
    warningHours,
  });
});

const proposalBase = Effect.fnUntraced(function* (session: Session) {
  const { snapshot } = session;
  const tip = snapshot.accepted;
  if (!tip) return snapshot;
  const prior = yield* effective(session, tip);
  return { ...snapshot, base: tip.head, prior };
});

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
  const patch = yield* inspect(
    yield* proposalBase(session),
    actor.principal,
    text,
  );
  yield* confirm;
  return patch;
});

// Reproduce a proposed diff under the reviewer's grant. This check neither
// authenticates the proposed attribution nor records an approval.
const samePatch = Schema.toEquivalence(SettingsPatch);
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
  const checked = yield* inspect(
    yield* proposalBase(session),
    patch.author,
    patch.yaml,
  );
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
  if (!tip) return yield* conflict();
  const current = yield* effective(session, tip);
  yield* session.confirm;
  return GitSettings.make({
    owner: "git",
    source: tip.source,
    head: tip.head,
    effective: ProjectConfig.make({ ...current, canEdit: false }),
  });
});
