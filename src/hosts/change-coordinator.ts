import { Array, Clock, Effect, Option, Result, Schema } from "effect";

import {
  CandidatePin,
  Change,
  ChangeScope,
  currentCandidatePin,
  currentProposal,
} from "../preview-plan/index.ts";
import {
  Principal,
  Receipt,
  ReleaseError,
  sameReceipt,
} from "../release/index.ts";
import {
  changeAuthority,
  grantsFor,
  type Policy,
  type verifier,
} from "./access.ts";
import {
  type ChangeDecision,
  type ChangeQuery,
  ChangeSequence,
  ChangeStreamId,
  type ChangeWrite,
  Comparison,
  DecisionEvent,
  type DecisionRecord,
  type PreviewFailure,
  ReviewDigest,
  SyncChange,
  type VerifyCandidate,
} from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
// Bind authenticatedWith to the exact policy used during authentication.
// Independently read the current policy under the live reservation.
type SettingsFence = {
  readonly authenticatedWith: (policy: typeof Policy.Type) => boolean;
  readonly confirmPolicy: () => typeof Policy.Type | undefined;
};
// Atomically compare the ETag, exact predecessor (null on creation), live
// policy, reservation and independent custody before advancing both copies.
// Hosted stores must refuse forked writes. Keep the comparison in operator
// custody and exclude the write conditions from the journal.
export interface SettingsStore extends Pick<Store, "get"> {
  putSettings(
    key: string,
    value: string,
    options: Parameters<Store["put"]>[2] & {
      readonly settingsPolicy: typeof Policy.Type;
      readonly comparison: typeof Comparison.Type;
      readonly predecessor: string | null;
    },
  ): ReturnType<Store["put"]>;
}
type JournalWriter =
  | { readonly kind: "ordinary"; readonly store: Store }
  | (SettingsFence & {
      readonly kind: "git-settings";
      readonly store: SettingsStore;
    });
type ChangeAuthority = ReturnType<typeof changeAuthority>;
type Request = typeof ChangeQuery.Type | typeof ChangeWrite.Type;
type Candidate = (typeof Comparison.Type.candidates)[number];
type ValidateReceipt = (
  receipt: typeof Receipt.Type,
) => Effect.Effect<void, Response>;
const verification = Schema.Struct({
  pin: CandidatePin,
  receipt: Receipt,
  verifier: Principal,
});
const journal = Schema.Struct({
  // Omit this field for ordinary Changes to preserve existing journal bytes.
  purpose: Schema.optionalKey(Schema.Literal("git-settings")),
  snapshot: SyncChange,
  reportedBy: Principal,
  sequence: ChangeSequence,
  decisions: Schema.Array(DecisionEvent),
  previews: Schema.optionalKey(
    Schema.Array(verification).check(Schema.isMaxLength(8)),
  ),
});
type Journal = typeof journal.Type;
const codec = Schema.fromJsonString(journal);
const strict = { onExcessProperty: "error" } as const;
const sameScope = Schema.toEquivalence(ChangeScope);
const sameChange = Schema.toEquivalence(Change);
const samePin = Schema.toEquivalence(CandidatePin);
const reject = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
const unavailable = () => reject(503);
const maximum = 512 * 1024;

// Only a newer observation can move a source. The immutable proposal, candidate
// set, base and aliases are part of the review, even on an A -> B -> A refresh.
function follows(previous: typeof Change.Type, incoming: typeof Change.Type) {
  const candidates = previous.candidates.map((old, index) => {
    const next = incoming.candidates[index];
    if (!next || next.generation <= old.generation) return old;
    return {
      ...old,
      generation: next.generation,
      revision: next.revision,
      available: next.available,
    };
  });
  return sameChange({ ...previous, candidates }, incoming);
}

function reviewCandidate(
  state: Journal,
  entry: (typeof Change.Type.candidates)[number],
  actor: ChangeAuthority,
  selected: Journal["decisions"][number] | undefined,
) {
  const pin = currentCandidatePin(state.snapshot.change, entry.candidateId);
  if (!pin) return;
  const last = state.decisions.findLast(
    (d) => d.action === "approve" && d.candidateId === pin.candidateId,
  );
  const approval = last ? record(last) : null;
  const approvalStatus = approvalState(state, actor, pin, last, selected);
  const current =
    entry.available &&
    pin.revision !== pin.base &&
    isSelected(selected, pin, last, actor, approvalStatus);
  const permissions = actions(actor, entry, current, approvalStatus, last?.by);
  return {
    current,
    row: {
      pin,
      available: entry.available,
      approval,
      approvalStatus,
      ...permissions,
    } satisfies Candidate,
  };
}

// A decision consumes the approval. Switching back to a previously selected
// alternative requires a fresh review, even when both heads are unchanged.
function approvalState(
  state: Journal,
  actor: ChangeAuthority,
  pin: Candidate["pin"],
  last: typeof DecisionEvent.Type | undefined,
  selected: typeof DecisionEvent.Type | undefined,
): Candidate["approvalStatus"] {
  if (!last) return "missing";
  if (last.generation !== pin.generation || last.revision !== pin.revision)
    return "stale";
  if (!actor.canApproveChange(last.by)) return "revoked";
  const used = state.decisions.findLast(
    (d) => d.action === "select" && d.candidateId === pin.candidateId,
  );
  if (
    used &&
    used.sequence > last.sequence &&
    (selected !== used || !actor.canSelectChange(used.by))
  )
    return "stale";
  return "current";
}

function isSelected(
  selected: typeof DecisionEvent.Type | undefined,
  pin: Candidate["pin"],
  last: typeof DecisionEvent.Type | undefined,
  actor: ChangeAuthority,
  status: Candidate["approvalStatus"],
) {
  return (
    selected?.candidateId === pin.candidateId &&
    selected.generation === pin.generation &&
    selected.revision === pin.revision &&
    status === "current" &&
    last !== undefined &&
    last.sequence < selected.sequence &&
    selected.by !== last.by &&
    actor.canSelectChange(selected.by)
  );
}

function actions(
  actor: ChangeAuthority,
  entry: (typeof Change.Type.candidates)[number],
  current: boolean,
  approvalStatus: Candidate["approvalStatus"],
  approvedBy: typeof Principal.Type | undefined,
) {
  const blockers: Candidate["blockers"][number][] = [];
  const nextActions: Candidate["nextActions"][number][] = [];
  if (!entry.available) blockers.push("source-unavailable");
  else if (entry.base === entry.revision) blockers.push("unchanged-base");
  else if (current) blockers.push("already-selected");
  else if (approvalStatus !== "current") {
    blockers.push(`approval-${approvalStatus}`);
    if (actor.canApproveChange(actor.principal)) nextActions.push("approve");
    else blockers.push("approval-not-permitted");
  } else if (approvedBy === actor.principal)
    blockers.push("independent-selector-required");
  else if (!actor.canSelectChange(actor.principal))
    blockers.push("selection-not-permitted");
  else nextActions.push("select");
  return { blockers, nextActions };
}

function record({
  by,
  reason,
  revision,
  generation,
}: typeof DecisionRecord.Type) {
  return { by, reason, revision, generation };
}

function journalKey(
  actor: Pick<ChangeAuthority, "issuer" | "audience">,
  scope: typeof ChangeScope.Type,
  changeId: typeof ChangeQuery.Type.changeId,
  purpose?: Journal["purpose"],
) {
  return [
    purpose === "git-settings" ? "settings-changes" : "changes",
    hash(actor.issuer + "\0" + actor.audience),
    scope.organizationId,
    scope.projectId,
    changeId,
  ].join("/");
}

export function changeStreamId(
  actor: Pick<ChangeAuthority, "issuer" | "audience">,
  scope: typeof ChangeScope.Type,
  changeId: typeof ChangeQuery.Type.changeId,
  purpose?: Journal["purpose"],
) {
  return ChangeStreamId.make(hash(journalKey(actor, scope, changeId, purpose)));
}

export const changeReviewDigest = (
  actor: Pick<ChangeAuthority, "issuer" | "audience">,
  bytes: string,
) =>
  ReviewDigest.make(hash(actor.issuer + "\0" + actor.audience + "\0" + bytes));

function comparisonFor(
  state: Journal,
  actor: ChangeAuthority,
  bytes: string,
  canRead: boolean,
) {
  const {
    snapshot: { change },
    sequence,
    reportedBy,
    decisions,
  } = state;
  const selected = decisions.findLast((d) => d.action === "select");
  const reviews = change.candidates.map((c) =>
    reviewCandidate(state, c, actor, selected),
  );
  const { proposal, proposalDigest } = currentProposal(change);
  return {
    scope: change.scope,
    proposal,
    proposalDigest,
    reportedBy,
    sequence,
    review: changeReviewDigest(actor, bytes),
    streamId: changeStreamId(
      actor,
      change.scope,
      change.changeId,
      state.purpose,
    ),
    settings: {
      origin: "site-policy",
      environment: "preview",
      canReport: canRead && canAct(actor, "sync"),
      canApprove: canRead && canAct(actor, "approve"),
      canSelect: canRead && canAct(actor, "select"),
      canVerify: canRead && canAct(actor, "verify"),
    },
    history: decisions,
    candidates: reviews.map((r) => r?.row),
    selection: selected
      ? {
          ...record(selected),
          candidateId: selected.candidateId,
          current: reviews.some((r) => r?.current),
        }
      : null,
  };
}

function compare(state: Journal, actor: Actor, bytes: string) {
  return Schema.decodeUnknownEffect(Comparison)(
    comparisonFor(state, actor, bytes, actor.allowed("read")),
  ).pipe(Effect.mapError(unavailable));
}

function settingsViewer<T extends ChangeAuthority>(actor: T) {
  return { ...actor, canSelectChange: () => false, canVerify: () => false };
}

// The committing actor wrote the last approval or the latest report.
// Rebuild its exact comparison before retaining it independently.
const readJournal = Schema.decodeUnknownOption(codec, strict);
const readComparison = Schema.decodeUnknownOption(Comparison, strict);
const sameComparison = Schema.toEquivalence(Comparison);
export function settingsJournalMatches(
  policy: typeof Policy.Type,
  bytes: string,
  comparison: typeof Comparison.Type,
  viewer: "writer" | { readonly readBy: typeof Principal.Type } = "writer",
) {
  const decoded = readJournal(bytes);
  if (Option.isNone(decoded) || decoded.value.purpose !== "git-settings")
    return false;
  const state = decoded.value;
  const last = state.decisions.at(-1);
  const writer = last?.sequence === state.sequence ? last.by : state.reportedBy;
  const principal = viewer === "writer" ? writer : viewer.readBy;
  const actor = settingsViewer(changeAuthority(policy, principal));
  const authorized =
    viewer === "writer"
      ? actor.canApproveChange(principal)
      : grantsFor(policy, principal).some((g) => g.preview !== null);
  if (
    !authorized ||
    !policy.changeScope ||
    !sameScope(policy.changeScope, state.snapshot.change.scope)
  )
    return false;
  const expected = readComparison(
    comparisonFor(state, actor, bytes, authorized),
  );
  return Option.isSome(expected) && sameComparison(expected.value, comparison);
}

export function receiptMatchesPin(
  receipt: typeof Receipt.Type,
  pin: typeof CandidatePin.Type,
) {
  return (
    receipt.changeId === pin.changeId &&
    receipt.version === pin.version &&
    receipt.proposalDigest === pin.proposalDigest &&
    receipt.head === pin.revision &&
    receipt.root === pin.root
  );
}

const withheld = (
  row: Candidate,
  reason: typeof PreviewFailure.Type,
): Candidate => ({ ...row, preview: { status: "unavailable", reason } });
const failures: Partial<Record<number, typeof PreviewFailure.Type>> = {
  404: "preview-missing",
  410: "preview-expired",
  412: "receipt-mismatch",
};

const withPreview = Effect.fn("change.preview")(function* (
  row: Candidate,
  state: Journal,
  actor: Actor,
  validate: ValidateReceipt,
): Effect.fn.Return<Candidate> {
  const { pin } = row;
  const preview = state.previews?.find(
    (p) => p.pin.candidateId === pin.candidateId,
  );
  if (!preview) return row;
  if (!row.available || pin.revision === pin.base || !samePin(preview.pin, pin))
    return { ...row, preview: { status: "stale" } };
  const { receipt, verifier } = preview;
  if (!actor.canVerify(verifier)) return withheld(row, "verifier-revoked");
  if (!receiptMatchesPin(receipt, pin))
    return withheld(row, "receipt-mismatch");
  const checked = yield* Effect.result(validate(receipt));
  if (Result.isFailure(checked))
    return withheld(
      row,
      failures[checked.failure.status] ?? "check-unavailable",
    );
  const { key, expires, artifactDigest } = receipt;
  return {
    ...row,
    preview: {
      status: "verified",
      ticket: { key, expires, artifactDigest },
      verifier,
    },
  };
});

const projectPreviews = Effect.fn("change.projectPreviews")(function* (
  view: typeof Comparison.Type,
  state: Journal,
  actor: Actor,
  validate: ValidateReceipt,
) {
  if (!state.previews?.length) return view;
  const candidates = yield* Effect.forEach(
    view.candidates,
    (row) => withPreview(row, state, actor, validate),
    { concurrency: 4 },
  );
  // A ticket checked early may expire while another receipt is still loading.
  const now = yield* Clock.currentTimeMillis;
  return {
    ...view,
    candidates: Array.map(candidates, (row): Candidate => {
      const { preview } = row;
      return preview?.status === "verified" && preview.ticket.expires <= now
        ? withheld(row, "preview-expired")
        : row;
    }),
  };
});

const verifyPreview = Effect.fn("change.verifyPreview")(function* (
  input: typeof VerifyCandidate.Type,
  state: Journal,
  bytes: string,
  actor: Actor,
  validate: ValidateReceipt,
) {
  const { change } = state.snapshot;
  const { candidateId, receipt } = input;
  if (input.review !== changeReviewDigest(actor, bytes))
    return yield* Effect.fail(reject(409));
  const pin = currentCandidatePin(change, candidateId);
  const candidate = change.candidates.find(
    (entry) => entry.candidateId === candidateId,
  );
  if (!pin || !candidate) return yield* Effect.fail(reject(404));
  if (!candidate.available || pin.revision === pin.base)
    return yield* Effect.fail(reject(409));
  if (!receiptMatchesPin(receipt, pin)) return yield* Effect.fail(reject(412));
  yield* validate(receipt);
  return {
    ...state,
    sequence: ChangeSequence.make(state.sequence + 1),
    previews: [
      ...(state.previews ?? []).filter(
        (p) => p.pin.candidateId !== candidateId,
      ),
      { pin, receipt, verifier: actor.principal },
    ],
  };
});

const decide = Effect.fn("change.decide")(function* (
  input: typeof ChangeDecision.Type,
  state: Journal,
  bytes: string,
  actor: Actor,
) {
  const view = yield* compare(state, actor, bytes);
  if (input.review !== view.review) return yield* Effect.fail(reject(409));
  const row = view.candidates.find(
    (c) => c.pin.candidateId === input.candidateId,
  );
  if (!row) return yield* Effect.fail(reject(404));
  if (!row.nextActions.includes(input.action)) {
    const forbidden =
      input.action === "select" && row.approval?.by === actor.principal;
    return yield* Effect.fail(reject(forbidden ? 403 : 409));
  }
  const sequence = ChangeSequence.make(state.sequence + 1);
  const { candidateId, generation, revision } = row.pin;
  const item = {
    sequence,
    action: input.action,
    reportedBy: state.reportedBy,
    candidateId,
    generation,
    revision,
    by: actor.principal,
    reason: input.reason,
  };
  return { ...state, sequence, decisions: [...state.decisions, item] };
});

function allowed(
  actor: Actor,
  action: (typeof ChangeWrite.Type)["action"] | "read",
): boolean {
  return actor.allowed("read") && canAct(actor, action);
}

function canAct(
  actor: ChangeAuthority,
  action: (typeof ChangeWrite.Type)["action"] | "read",
): boolean {
  switch (action) {
    case "read":
      return true;
    case "verify":
      return actor.canVerify(actor.principal);
    case "select":
      return actor.canSelectChange(actor.principal);
    case "sync":
    case "approve":
      return actor.canApproveChange(actor.principal);
  }
}

const keyFor = Effect.fn("change.key")(function* (
  actor: Actor,
  input: Request,
  purpose?: Journal["purpose"],
) {
  const scope = actor.changeScope;
  if (!scope) return yield* Effect.fail(reject(404));
  const action = "action" in input ? input.action : "read";
  if (!allowed(actor, action)) return yield* Effect.fail(reject(403));
  if ("change" in input && !sameScope(scope, input.change.scope))
    return yield* Effect.fail(reject(403));
  const changeId = "change" in input ? input.change.changeId : input.changeId;
  const key = journalKey(actor, scope, changeId, purpose);
  return { key, scope, changeId, ...(purpose && { purpose }) };
});

const load = Effect.fn("change.load")(function* (
  store: Pick<Store, "get">,
  location: Effect.Success<ReturnType<typeof keyFor>>,
) {
  const { key, scope, changeId } = location;
  const obj = yield* Effect.tryPromise({
    try: () => store.get(key),
    catch: unavailable,
  });
  if (obj && obj.size > maximum) return yield* Effect.fail(unavailable());
  const bytes = obj
    ? yield* Effect.tryPromise({ try: () => obj.text(), catch: unavailable })
    : "";
  const state = obj
    ? yield* Schema.decodeEffect(codec)(bytes, strict).pipe(
        Effect.mapError(unavailable),
      )
    : null;
  if (
    state &&
    (state.purpose !== location.purpose ||
      state.snapshot.change.changeId !== changeId ||
      !sameScope(scope, state.snapshot.change.scope))
  )
    return yield* Effect.fail(unavailable());
  return { state, bytes, etag: obj?.etag };
});

// Keep only the selected decision and its dependencies. Reporting an unrelated
// alternative must not invalidate an otherwise identical release.
const pinCodec = Schema.fromJsonString(CandidatePin);
const PinDigest = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("SelectedPinDigest"),
);
export const selectedPinDigest = (pin: typeof CandidatePin.Type) =>
  Schema.encodeEffect(pinCodec)(pin).pipe(
    Effect.map((encoded) => PinDigest.make(hash(encoded))),
  );

export const ReleaseSelection = Schema.Struct({
  streamId: ChangeStreamId,
  candidateId: CandidatePin.fields.candidateId,
  generation: CandidatePin.fields.generation,
  pinDigest: PinDigest,
  sequence: ChangeSequence,
  selectedBy: Principal,
  approvedBy: Principal,
  verifiedBy: Principal,
});
const mismatch = () => ReleaseError.make({ reason: "evidence-mismatch" });

// Release evidence identifies the journal at promotion. The current selection
// can subsequently move without changing the proposal for that release.
export const releasedProposal = Effect.fn("change.releasedProposal")(function* (
  store: Store,
  actor: Actor,
  receipt: typeof Receipt.Type,
  streamId: typeof ChangeStreamId.Type,
) {
  const { key, scope, changeId } = yield* keyFor(actor, {
    changeId: receipt.changeId,
  });
  if (hash(key) !== streamId) return yield* Effect.fail(reject(404));
  const { state } = yield* load(store, { key, scope, changeId });
  const entry = state?.snapshot.change.proposals.find(
    ({ proposal, proposalDigest }) =>
      proposal.version === receipt.version &&
      proposalDigest === receipt.proposalDigest,
  );
  if (!entry) return yield* Effect.fail(reject(404));
  return entry.proposal;
});

function selectedCheck(
  state: Journal,
  actor: ChangeAuthority,
  receipt: typeof Receipt.Type,
) {
  const decision = state.decisions.findLast(
    (event) => event.action === "select",
  );
  if (!decision) return;
  const entry = state.snapshot.change.candidates.find(
    (row) => row.candidateId === decision.candidateId,
  );
  if (!entry) return;
  const review = reviewCandidate(state, entry, actor, decision);
  if (!review?.current || !review.row.approval) return;
  const { pin, approval } = review.row;
  const preview = state.previews?.find(
    (item) => item.pin.candidateId === pin.candidateId,
  );
  if (
    !preview ||
    !samePin(preview.pin, pin) ||
    !actor.canVerify(preview.verifier) ||
    !receiptMatchesPin(receipt, pin) ||
    !sameReceipt(preview.receipt, receipt)
  )
    return;
  return {
    pin,
    decision,
    approvedBy: approval.by,
    verifiedBy: preview.verifier,
  };
}

export const releaseSelection = Effect.fn("change.releaseSelection")(function* (
  store: Store,
  actor: ChangeAuthority,
  receipt: typeof Receipt.Type,
) {
  const scope = actor.changeScope;
  if (!scope) return undefined;
  const { changeId } = receipt;
  const key = journalKey(actor, scope, changeId);
  const { state } = yield* load(store, { key, scope, changeId }).pipe(
    Effect.mapError(() => ReleaseError.make({ reason: "unavailable" })),
  );
  const check = state && selectedCheck(state, actor, receipt);
  if (!check) return yield* mismatch();
  if (receipt.expires <= (yield* Clock.currentTimeMillis))
    return yield* ReleaseError.make({ reason: "preview-expired" });
  // Bind the entire pin without copying source aliases or free text into
  // permanent release records. The sequence identifies this selection event.
  const pinDigest = yield* selectedPinDigest(check.pin).pipe(
    Effect.mapError(() => ReleaseError.make({ reason: "unavailable" })),
  );
  return {
    streamId: ChangeStreamId.make(hash(key)),
    candidateId: check.pin.candidateId,
    generation: check.pin.generation,
    pinDigest,
    sequence: check.decision.sequence,
    selectedBy: check.decision.by,
    approvedBy: check.approvedBy,
    verifiedBy: check.verifiedBy,
  };
});

function matchesExpected(input: Request, state: Journal | null) {
  return (
    !("expected" in input) ||
    (input.expected === (state?.sequence ?? 0) &&
      input.expected !== Number.MAX_SAFE_INTEGER)
  );
}

// This is the single Change writer. One R2 object and one conditional write
// linearise source refreshes, decisions and verification. Never touch release state.
const coordinate = Effect.fn("change.coordinate")(function* (
  writer: JournalWriter,
  actor: Actor,
  input: Request,
  validate: ValidateReceipt,
) {
  const purpose = writer.kind === "git-settings" ? writer.kind : undefined;
  const location = yield* keyFor(actor, input, purpose);
  const { key } = location;
  const { state, bytes, etag } = yield* load(writer.store, location);
  if (!matchesExpected(input, state)) return yield* Effect.fail(reject(409));
  const commit = (next: Journal) =>
    persist(
      writer,
      { key, etag, predecessor: state ? bytes : null },
      next,
      actor,
      validate,
    );
  const read = (current: Journal) =>
    compare(current, actor, bytes).pipe(
      Effect.flatMap((view) => projectPreviews(view, current, actor, validate)),
    );

  if ("change" in input) {
    if (state && !follows(state.snapshot.change, input.change))
      return yield* Effect.fail(reject(409));
    if (state && sameChange(state.snapshot.change, input.change))
      return yield* read(state);
    return yield* commit({
      ...state,
      ...(purpose && { purpose }),
      snapshot: input,
      reportedBy: actor.principal,
      sequence: ChangeSequence.make(input.expected + 1),
      decisions: state?.decisions ?? [],
    });
  }
  if (!state) return yield* Effect.fail(reject(404));
  if (!("action" in input)) return yield* read(state);
  if (input.action === "verify")
    return yield* commit(
      yield* verifyPreview(input, state, bytes, actor, validate),
    );
  return yield* commit(yield* decide(input, state, bytes, actor));
});

function confirmsActor(policy: typeof Policy.Type, actor: Actor) {
  return (
    policy.issuer === actor.issuer &&
    policy.audience === actor.audience &&
    policy.changeScope !== undefined &&
    actor.changeScope !== undefined &&
    sameScope(policy.changeScope, actor.changeScope) &&
    changeAuthority(policy, actor.principal).canApproveChange(actor.principal)
  );
}

const persist = Effect.fn("change.persist")(function* (
  writer: JournalWriter,
  target: {
    readonly key: string;
    readonly etag: string | undefined;
    readonly predecessor: string | null;
  },
  next: Journal,
  actor: Actor,
  validate: ValidateReceipt,
) {
  const { key, etag } = target;
  const encoded = yield* Schema.encodeEffect(codec)(next).pipe(
    Effect.mapError(unavailable),
  );
  // Reserve space to invalidate old pins at the decision limit. The only
  // variable-length refresh data is eight revisions, counters and reporter.
  const limit =
    next.snapshot.expected + 1 === next.sequence ? maximum : maximum - 4096;
  if (new TextEncoder().encode(encoded).length > limit)
    return yield* Effect.fail(reject(413));
  const view = yield* compare(next, actor, encoded);
  const clock = writer.kind === "git-settings" ? yield* Clock.Clock : undefined;
  const condition: Parameters<Store["put"]>[2] = {
    onlyIf:
      etag !== undefined ? { etagMatches: etag } : { etagDoesNotMatch: "*" },
  };
  const denied = Symbol();
  const saved = yield* Effect.tryPromise({
    try: () => {
      if (writer.kind === "ordinary")
        return writer.store.put(key, encoded, condition);
      if (!clock || !actor.sessionActiveAt(clock.currentTimeMillisUnsafe()))
        throw denied;
      const settingsPolicy = writer.confirmPolicy();
      if (
        !settingsPolicy ||
        !confirmsActor(settingsPolicy, actor) ||
        writer.authenticatedWith(settingsPolicy) !== true
      )
        throw denied;
      return writer.store.putSettings(key, encoded, {
        ...condition,
        settingsPolicy,
        comparison: view,
        predecessor: target.predecessor,
      });
    },
    catch: (error) => (error === denied ? reject(403) : unavailable()),
  });
  if (!saved) return yield* Effect.fail(reject(409));
  return yield* projectPreviews(view, next, actor, validate);
});

// Purpose is fixed by the trusted entrypoint, never by the wire request.
export const coordinateChange = (
  store: Store,
  actor: Actor,
  input: Request,
  validate: ValidateReceipt,
) => coordinate({ kind: "ordinary", store }, actor, input, validate);

export const coordinateSettingsChange = (
  store: SettingsStore,
  actor: Actor & SettingsFence,
  input: Request,
) =>
  coordinate(
    {
      kind: "git-settings",
      store,
      authenticatedWith: actor.authenticatedWith,
      confirmPolicy: actor.confirmPolicy,
    },
    settingsViewer(actor),
    input,
    () => Effect.fail(reject(403)),
  );
