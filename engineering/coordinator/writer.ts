import type { R2Bucket, SyncKvStorage } from "@cloudflare/workers-types";
import { Effect } from "effect";

import { deny } from "./authority.ts";
import { startedEmpty } from "./journal.ts";
import type { Bindings } from "./worker.ts";

export interface TrustedBindings extends Bindings {
  CONTROL: R2Bucket;
}

// The first signed Request creates the environment in empty storage.
export const canSeed = (kv: SyncKvStorage) =>
  Array.from(kv.list({ limit: 1 })).length === 0;

// Refuse storage that is neither empty nor seeded from the empty release.
export const ownsStorage = (kv: SyncKvStorage) =>
  kv.get("state") === undefined ? canSeed(kv) : startedEmpty(kv);

// One release authority per environment. A gateway that publishes on its own
// keeps this object in the same bucket, so the coordinator must not write.
const gatewayRelease = "release";
export const checkWriter = Effect.fnUntraced(function* ({
  STORE,
}: Pick<TrustedBindings, "STORE">) {
  const other = yield* Effect.tryPromise({
    try: () => STORE.head(gatewayRelease),
    catch: () => deny(503),
  });
  if (other) return yield* Effect.fail(deny(409));
});
