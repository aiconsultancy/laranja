import type { SyncKvStorage } from "@cloudflare/workers-types";
import { DateTime, Option, Schema, type SchemaAST } from "effect";

import { Principal, type State } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import {
  Change,
  Environment,
  Generation,
  inFlight,
  isRollback,
} from "./environment.ts";
import { Delegation, Expiry } from "./permissions.ts";
import { proofBindings, snapshot } from "./snapshot.ts";

export const Authority = Schema.Struct({
  policyVersion: Schema.NonEmptyString.pipe(Schema.brand("TrialPolicyVersion")),
  expires: Expiry,
  delegation: Schema.optionalKey(Delegation),
});

export const Position = Schema.Int.check(Schema.isGreaterThan(0)).pipe(
  Schema.brand("TrialJournalPosition"),
);
export const HistoryRow = Schema.Struct({
  position: Position,
  operation: Change.fields.operation,
  generation: Generation,
  result: Change.reply.fields.result,
  actor: Principal,
  delegator: Schema.NullOr(Principal),
  plan: Change.fields.plan,
});

export const Receipt = Schema.Struct({
  result: Change.reply.fields.result,
  generation: Generation,
  operation: Change.fields.operation,
});
export const JournalEntry = Schema.Struct({
  input: Change,
  receipt: Receipt,
  authority: Schema.optionalKey(Authority),
});
const strict = {
  onExcessProperty: "error",
} satisfies SchemaAST.ParseOptions;
const decodeEntry = Schema.decodeUnknownOption(JournalEntry, strict);
const counter = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0));
const sameTarget = Schema.toEquivalence(Target);

export const RecoveryReceipt = Schema.Struct({
  target: Target,
  operator: Principal,
  acknowledgedAt: Schema.Natural,
  authority: Authority,
});
export const reconcileKey = (target: typeof Target.Type) =>
  "recovery:reconcile:" + target.operation;

export const RollbackRecoveryReceipt = Schema.Struct({
  target: Target,
  original: Principal,
  operator: Principal,
  recordedAt: Schema.Natural,
  authority: Authority,
});
const decodeRollbackRecovery = Schema.decodeUnknownOption(
  RollbackRecoveryReceipt,
  strict,
);
export const rollbackRecoveryKey = (target: typeof Target.Type) =>
  "recovery:resume-rollback:" + target.operation;

export function rollbackRecovery(
  kv: Pick<SyncKvStorage, "get">,
  target: typeof Target.Type,
) {
  const saved = kv.get(rollbackRecoveryKey(target));
  if (saved === undefined) return undefined;
  const receipt = decodeRollbackRecovery(saved);
  if (
    Option.isNone(receipt) ||
    !sameTarget(receipt.value.target, target) ||
    receipt.value.authority.delegation ||
    !receipt.value.original.startsWith("user:") ||
    !receipt.value.operator.startsWith("user:") ||
    receipt.value.original === receipt.value.operator
  )
    return null;
  return receipt.value;
}

export function recoveryAttribution(
  receipt: typeof RollbackRecoveryReceipt.Type,
) {
  const { original, operator, recordedAt } = receipt;
  return { original, operator, recordedAt };
}

export function commandKey(input: Change) {
  return journalKey(input.action._tag, input.operation);
}

export function journalKey(
  tag: Change["action"]["_tag"],
  operation: Change["operation"],
) {
  return (
    (tag === "Request" || tag === "Rollback" ? "admit" : tag) + ":" + operation
  );
}

export function executionEntry(
  kv: Pick<SyncKvStorage, "get">,
  target: typeof Target.Type,
) {
  const action = isRollback(target.plan) ? "Rollback" : "Start";
  const record = decodeEntry(kv.get(journalKey(action, target.operation)));
  if (Option.isNone(record)) return undefined;
  const { input, receipt, authority } = record.value;
  const { scope, operation, plan } = input;
  if (
    authority !== undefined &&
    input.action._tag === action &&
    input.allowed &&
    receipt.result === "executing" &&
    receipt.operation === operation &&
    input.generation + 1 === receipt.generation &&
    sameTarget(
      { scope, operation, plan, generation: receipt.generation },
      target,
    )
  )
    return { input, receipt, authority };
  return undefined;
}

export function started(kv: SyncKvStorage, target: typeof Target.Type) {
  return executionEntry(kv, target) !== undefined;
}

// Both indexes and the snapshot commit in the caller's single SQLite transaction.
export function append(
  kv: SyncKvStorage,
  input: Change,
  receipt: typeof Receipt.Type,
  authority?: typeof Authority.Type,
) {
  const last = kv.get("count");
  if (!Schema.is(counter)(last)) return false;
  const position = Schema.decodeOption(Position)(last + 1);
  const entry = Schema.encodeOption(JournalEntry)({
    input,
    receipt,
    ...(authority ? { authority } : {}),
  });
  if (Option.isNone(position) || Option.isNone(entry)) return false;
  const key = commandKey(input);
  const slot = "order:" + position.value;
  if (kv.get(slot) !== undefined || kv.get(key) !== undefined) return false;
  kv.put(key, entry.value);
  kv.put(slot, key);
  kv.put("count", position.value);
  return true;
}

// Limit the local single-batch rebuild, never the authoritative journal.
export const projectionLimit = 64;

export function records(
  kv: SyncKvStorage,
  scope: Change["scope"],
  recent = false,
) {
  const count = kv.get("count");
  if (!Schema.is(counter)(count)) return undefined;
  if (!recent && count > projectionLimit) return "oversized";
  const rows: (typeof HistoryRow.Type)[] = [];
  for (let i = Math.max(1, count - projectionLimit + 1); i <= count; i++) {
    const key = kv.get("order:" + i);
    if (typeof key !== "string") return undefined;
    const record = decodeEntry(kv.get(key));
    if (Option.isNone(record)) return undefined;
    const { input, receipt } = record.value;
    if (
      input.scope !== scope ||
      input.operation !== receipt.operation ||
      commandKey(input) !== key
    )
      return undefined;
    rows.push(
      HistoryRow.make({
        ...receipt,
        position: Position.make(i),
        actor: input.actor,
        delegator: record.value.authority?.delegation?.delegator ?? null,
        plan: input.plan,
      }),
    );
  }
  return rows;
}

type JournalReader = Pick<SyncKvStorage, "get" | "list">;
const sameState = Schema.toEquivalence(Environment.definition.state);

// KV order is lexical (1, 10, 11, 2). Count real slots in fixed pages,
// then fetch by numeric position. Never iterate up to a stored count.
function* slots(kv: JournalReader, prefix: string) {
  let startAfter: string | undefined;
  for (;;) {
    let size = 0;
    for (const [key] of kv.list({
      prefix,
      limit: projectionLimit,
      ...(startAfter ? { startAfter } : {}),
    })) {
      startAfter = key;
      size++;
      yield key;
    }
    if (size < projectionLimit) return;
  }
}

// A policy version names a single uninterrupted span. The refresh is
// not an ordered command. It may fall anywhere after its Observe, up to
// dispatch. A promotion dispatch still requires the Start policy.
export function policyHistory(
  current: (typeof Authority.Type)["policyVersion"],
) {
  type Version = typeof current;
  const closed = new Set<Version>();
  let active: Version | undefined;
  let refresh: Version | undefined;
  let gap = false;
  function record(version: Version) {
    if (closed.has(version)) return false;
    if (active !== undefined && version !== active) {
      if (active === current) return false;
      closed.add(active);
      gap = true;
    }
    active = version;
    if (refresh === version) refresh = undefined;
    return true;
  }
  return {
    record,
    refreshed(version: Version) {
      if (closed.has(version)) return false;
      refresh = version === active ? undefined : version;
      gap = false;
      return true;
    },
    dispatched() {
      if (refresh === undefined) return true;
      // No ordered row used this version. It must fit between two
      // distinct versions and cannot be seen again after dispatch.
      if (!gap || refresh === current) return false;
      closed.add(refresh);
      refresh = undefined;
      return true;
    },
  };
}

// Reuse the aggregate's pure prediction and reply. The receipt reader
// supplies the same report checks used for the last applied target.
export function inspectJournal(
  kv: JournalReader,
  original: typeof State.Type,
  source: typeof Target.Type,
  retained: typeof Environment.definition.state.Type,
  applied: typeof Target.Type,
  stages: Iterable<typeof State.Type>,
  chronological: (
    input: Change,
    authority: typeof Authority.Type,
    after: typeof Environment.definition.state.Type,
  ) => boolean,
) {
  const count = kv.get("count");
  if (!Schema.is(counter)(count)) return;
  const seed = Schema.decodeOption(Environment.definition.state)(
    snapshot(source.scope, original),
    strict,
  );
  const bind = proofBindings(original, stages, retained);
  if (!bind || Option.isNone(seed)) return;
  let state = seed.value;
  let served = source;
  let position = 0;
  let latest: { input: Change; authority: typeof Authority.Type } | undefined;
  // Only a cancelled reservation can repeat an admission at the same
  // generation without violating the model. The writer never reuses a key.
  const cancelled = new Set<Change["operation"]>();
  const now = DateTime.makeUnsafe(0); // Decisions use recorded facts, never the replay clock.
  for (const _ of slots(kv, "order:")) {
    if (++position > count) return;
    const key = kv.get("order:" + position);
    if (
      typeof key !== "string" ||
      !/^(?:Start|Approve|admit|Observe|Cancel):[a-z][a-z0-9-]{0,62}$/.test(key)
    )
      return;
    const row = decodeEntry(kv.get(key));
    if (Option.isNone(row)) return;
    const { input, authority, receipt } = row.value;
    const { scope, operation, plan, generation, action } = input;
    if (
      !authority ||
      scope !== source.scope ||
      commandKey(input) !== key ||
      operation !== receipt.operation ||
      cancelled.has(operation) ||
      ((action._tag === "Request" || action._tag === "Rollback") &&
        !bind(action))
    )
      return;
    const outcome = Environment.predict(state, input, { now, commandId: key });
    if (
      outcome._tag !== "Accepted" ||
      !chronological(input, authority, outcome.state) ||
      outcome.state.generation !== receipt.generation ||
      Environment.definition.reply?.Change(outcome.state, outcome.events)
        ?.result !== receipt.result
    )
      return;
    if (action._tag === "Cancel") cancelled.add(operation);
    if (action._tag === "Observe")
      served = { scope, operation, plan, generation };
    if (state.generation !== outcome.state.generation) cancelled.clear();
    state = outcome.state;
    latest = { input, authority };
  }
  if (position !== count || !sameState(state, retained)) return;
  if (inFlight(state) && state.generation === applied.generation)
    served = state;
  if (!sameTarget(served, applied)) return;

  // Every indexed row above is distinct. Equal cardinality rules out
  // orphan commands, including a completely unindexed cancellation.
  for (const prefix of ["admit:", "Approve:", "Start:", "Observe:", "Cancel:"])
    for (const _ of slots(kv, prefix)) if (--position < 0) return;
  return position === 0 ? { latest } : undefined;
}
