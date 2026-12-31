import type { R2Bucket, SyncKvStorage } from "@cloudflare/workers-types";
import { Effect } from "effect";

import { deny, policyUse } from "./authority.ts";
import type { Generation, Scope } from "./environment.ts";
import type { JournalReader, RollbackRecoveryReceipt } from "./journal.ts";
import { orderedPolicies, type PolicySnapshot } from "./policy-order.ts";
import { releaseTimeline } from "./timeline.ts";
import type { Bindings } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
}

const conflict = () => deny(409);

// The first signed Request creates the environment in empty storage.
export const canSeed = (kv: SyncKvStorage) =>
  Array.from(kv.list({ limit: 1 })).length === 0;

// One release authority per environment. A gateway that publishes on its own
// keeps this object in the same bucket, so the coordinator must not write.
const gatewayRelease = "release";
export const checkWriter = Effect.fnUntraced(function* ({
  STORE,
}: Pick<TrustedBindings, "STORE">) {
  const other = yield* Effect.tryPromise({
    try: () => STORE.head(gatewayRelease),
    catch: conflict,
  });
  if (other) return yield* Effect.fail(conflict());
});

export function switchJournal(
  kv: JournalReader,
  scope: typeof Scope.Type,
  through: number,
  policy: PolicySnapshot,
) {
  const result = releaseTimeline(kv, scope, through);
  if (
    result &&
    orderedPolicies(
      {
        prefix: [],
        windows: result.windows,
        suffix: [policyUse(policy.authority, through)],
      },
      policy,
    )
  )
    return result;
  return undefined;
}

export function afterPredecessor(
  kv: JournalReader,
  scope: typeof Scope.Type,
  generation: typeof Generation.Type,
  through: number,
  policy: PolicySnapshot,
  claim?: typeof RollbackRecoveryReceipt.Type,
) {
  if (claim && claim.recordedAt > through) return false;
  const prior = switchJournal(kv, scope, through, policy);
  if (!prior || prior.acknowledged) return false;
  if (!prior.applied) return generation === 0;
  return prior.applied.generation === generation;
}
