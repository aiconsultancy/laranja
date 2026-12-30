import { Effect, Option, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import type { Target } from "./delivery.ts";
import { type DesiredBucket, matchesDesired } from "./desired.ts";
import { Scope } from "./environment.ts";
import type { InspectionStore } from "./handover.ts";
import { Authority } from "./journal.ts";
import {
  boundaryKey,
  type FrozenImportDigest,
  legacyImportSnapshot,
  reservationKey,
} from "./migration.ts";
import { Rules } from "./permissions.ts";
import { readOrigin } from "./static-origin.ts";

export const FrozenPolicy = Schema.Struct({
  rules: Rules,
  policyVersion: Authority.fields.policyVersion,
  at: Schema.Natural,
});
type Operation = typeof Target.Type.operation;
const validPolicy = Schema.decodeUnknownOption(FrozenPolicy, {
  onExcessProperty: "error",
});
const snapshot = Schema.fromJsonString(Schema.JsonObject);
const decode = Schema.decodeOption(snapshot);
const encode = Schema.encodeOption(snapshot);

export function frozenStore(rows: Record<string, unknown>): InspectionStore {
  const keys = Object.keys(rows).sort();
  return {
    get: (key) => rows[key],
    *list({ prefix, startAfter, limit }) {
      // Seek each page instead of rescanning all previous journal slots.
      let first = 0;
      let end = keys.length;
      while (first < end) {
        const mid = Math.floor((first + end) / 2);
        const key = keys[mid];
        if (
          key !== undefined &&
          (key < prefix || (startAfter !== undefined && key <= startAfter))
        )
          first = mid + 1;
        else end = mid;
      }
      for (let i = first; i < first + limit; i++) {
        const key = keys[i];
        if (!key?.startsWith(prefix)) return;
        yield [key, rows[key]];
      }
    },
  };
}

// Offline only. Compare against an independently retained pin of the
// complete frozen export, including all original execution keys. Never
// substitute the digest of the candidate being inspected.
export function upgradeLegacyImport(
  frozen: string,
  scope: typeof Scope.Type,
  digest: typeof FrozenImportDigest.Type,
  policy: typeof FrozenPolicy.Type,
) {
  return convert(frozen, scope, digest, policy);
}

// Read the independently selected static installation under the same freeze.
// Never infer provider success from the coordinator export.
export const upgradeLegacyStaticImport = Effect.fnUntraced(function* (
  frozen: string,
  scope: typeof Scope.Type,
  digest: typeof FrozenImportDigest.Type,
  policy: typeof FrozenPolicy.Type,
  { origin, desired }: { origin: DesiredBucket; desired: DesiredBucket },
) {
  if (!Schema.is(Scope)(scope)) return;
  const target = yield* readOrigin(origin, scope);
  // Match the static origin's 4 KiB bound before reading the pointer body.
  if (!target || !(yield* matchesDesired(desired, target, 4096))) return;
  return convert(frozen, scope, digest, policy, target);
});

function convert(
  frozen: string,
  scope: typeof Scope.Type,
  digest: typeof FrozenImportDigest.Type,
  policy: typeof FrozenPolicy.Type,
  staticOrigin?: typeof Target.Type,
) {
  if (
    !Schema.is(Scope)(scope) ||
    Option.isNone(validPolicy(policy)) ||
    policy.rules.scope !== scope ||
    hash(frozen) !== digest
  )
    return;
  const rows = Option.getOrUndefined(decode(frozen));
  if (!rows || Option.getOrUndefined(encode(rows)) !== frozen) return;
  const kv = frozenStore(rows);
  const staged = legacyImportSnapshot(
    kv,
    scope,
    Object.keys(rows).length,
    { rules: policy.rules, authority: { policyVersion: policy.policyVersion } },
    policy.at,
    staticOrigin,
  );
  if (!staged) return;
  const { binding, labels: labelsToReserve, inventory } = staged;
  const reservations: Record<string, unknown> = {
    [reservationKey]: { digest, binding, inventory },
  };
  let previous: Operation | null = null;
  const labels: (Operation | null)[] = [...labelsToReserve].sort();
  labels.push(null);
  for (const next of labels) {
    const row = { digest, previous, next };
    reservations[boundaryKey(row)] = row;
    previous = next;
  }
  return { ...rows, ...reservations };
}
