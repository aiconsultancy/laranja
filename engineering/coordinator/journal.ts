import type { SyncKvStorage } from "@cloudflare/workers-types";
import { Option, Schema, type SchemaAST } from "effect";

import { Principal } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Change, Generation, isRollback } from "./environment.ts";
import { Delegation, Expiry } from "./permissions.ts";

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
