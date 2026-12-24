import { Effect, Schema } from "effect";

import {
  CandidateId,
  Change,
  ChangeScope,
  currentCandidatePin,
  currentProposal,
} from "../preview-plan/index.ts";
import { Principal } from "../release/index.ts";
import type { verifier } from "./access.ts";
import {
  ChangeDecision,
  type ChangeQuery,
  ChangeSequence,
  type ChangeWrite,
  Comparison,
  DecisionRecord,
  SyncChange,
} from "./hosted-change.ts";
import { hash } from "./import-site.ts";
import type { Store } from "./store.ts";

type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
type Request = typeof ChangeQuery.Type | typeof ChangeWrite.Type;
type Candidate = (typeof Comparison.Type.candidates)[number];
const decision = Schema.Struct({
  ...DecisionRecord.fields,
  reportedBy: Principal,
  action: ChangeDecision.fields.action,
  candidateId: CandidateId,
  sequence: ChangeSequence,
});
const journal = Schema.Struct({
  snapshot: SyncChange,
  reportedBy: Principal,
  sequence: ChangeSequence,
  decisions: Schema.Array(decision),
});
type Journal = typeof journal.Type;
const codec = Schema.fromJsonString(journal);
const strict = { onExcessProperty: "error" } as const;
const sameScope = Schema.toEquivalence(ChangeScope);
const sameChange = Schema.toEquivalence(Change);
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
  actor: Actor,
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
  actor: Actor,
  pin: Candidate["pin"],
  last: typeof decision.Type | undefined,
  selected: typeof decision.Type | undefined,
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
  selected: typeof decision.Type | undefined,
  pin: Candidate["pin"],
  last: typeof decision.Type | undefined,
  actor: Actor,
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
  actor: Actor,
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

function compare(state: Journal, actor: Actor, bytes: string) {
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
  return Schema.decodeUnknownEffect(Comparison)({
    scope: change.scope,
    proposal,
    proposalDigest,
    reportedBy,
    sequence,
    review: hash(actor.issuer + "\0" + actor.audience + "\0" + bytes),
    candidates: reviews.map((r) => r?.row),
    selection: selected
      ? {
          ...record(selected),
          candidateId: selected.candidateId,
          current: reviews.some((r) => r?.current),
        }
      : null,
  }).pipe(Effect.mapError(unavailable));
}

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

const keyFor = Effect.fn("change.key")(function* (
  actor: Actor,
  input: Request,
) {
  const scope = actor.changeScope;
  if (!scope) return yield* Effect.fail(reject(404));
  const action = "action" in input ? input.action : "read";
  if (
    !actor.allowed("read") ||
    (action === "select"
      ? !actor.canSelectChange(actor.principal)
      : action !== "read" && !actor.canApproveChange(actor.principal))
  )
    return yield* Effect.fail(reject(403));
  if ("change" in input && !sameScope(scope, input.change.scope))
    return yield* Effect.fail(reject(403));
  const changeId = "change" in input ? input.change.changeId : input.changeId;
  const key = [
    "changes",
    hash(actor.issuer + "\0" + actor.audience),
    scope.organizationId,
    scope.projectId,
    changeId,
  ].join("/");
  return { key, scope, changeId };
});

const load = Effect.fn("change.load")(function* (
  store: Store,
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
    (state.snapshot.change.changeId !== changeId ||
      !sameScope(scope, state.snapshot.change.scope))
  )
    return yield* Effect.fail(unavailable());
  return { state, bytes, etag: obj?.etag };
});

// This is the single Change writer. One R2 object and one conditional write
// linearise source refreshes and human/agent decisions. Never touch release state.
export const coordinateChange = Effect.fn("change.coordinate")(function* (
  store: Store,
  actor: Actor,
  input: Request,
) {
  const location = yield* keyFor(actor, input);
  const { key } = location;
  const { state, bytes, etag } = yield* load(store, location);
  if (
    "expected" in input &&
    (input.expected !== (state?.sequence ?? 0) ||
      input.expected === Number.MAX_SAFE_INTEGER)
  )
    return yield* Effect.fail(reject(409));
  let next: Journal;
  if ("change" in input) {
    if (state && !follows(state.snapshot.change, input.change))
      return yield* Effect.fail(reject(409));
    if (state && sameChange(state.snapshot.change, input.change))
      return yield* compare(state, actor, bytes);
    next = {
      snapshot: input,
      reportedBy: actor.principal,
      sequence: ChangeSequence.make(input.expected + 1),
      decisions: state?.decisions ?? [],
    };
  } else {
    if (!state) return yield* Effect.fail(reject(404));
    if (!("action" in input)) return yield* compare(state, actor, bytes);
    next = yield* decide(input, state, bytes, actor);
  }
  return yield* persist(store, key, etag, next, actor);
});
const persist = Effect.fn("change.persist")(function* (
  store: Store,
  key: string,
  etag: string | undefined,
  next: Journal,
  actor: Actor,
) {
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
  const saved = yield* Effect.tryPromise({
    try: () =>
      store.put(key, encoded, {
        onlyIf:
          etag !== undefined
            ? { etagMatches: etag }
            : { etagDoesNotMatch: "*" },
      }),
    catch: unavailable,
  });
  if (!saved) return yield* Effect.fail(reject(409));
  return view;
});
