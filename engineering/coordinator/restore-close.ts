import type { SyncKvStorage } from "@cloudflare/workers-types";
import { Option, Schema } from "effect";

import { OrderDigest } from "./handover-order.ts";
import { reopeningKey } from "./handover-records.ts";
import { ImportSource } from "./handover.ts";

export const restoreOrderKey = "handover:restore-order";
const RestoreClose = Schema.Struct({
  digest: OrderDigest,
  fence: Schema.NonEmptyString,
  confirmedAttempts: Schema.optionalKey(
    Schema.Int.check(Schema.isGreaterThan(0)),
  ),
});
export const StoredClose = Schema.Union([RestoreClose, OrderDigest]);
const decodeClose = Schema.decodeUnknownOption(StoredClose, {
  onExcessProperty: "error",
});

export const recordClose = (
  kv: Pick<SyncKvStorage, "put">,
  digest: typeof OrderDigest.Type,
  fence: string,
  confirmedAttempts?: number,
) =>
  kv.put(
    restoreOrderKey,
    RestoreClose.make({
      digest,
      fence,
      ...(confirmedAttempts === undefined ? {} : { confirmedAttempts }),
    }),
  );

// Earlier writers stored only the digest or relied on the unique execution.
// A malformed record must never enter either compatibility path.
export function readClose(kv: { get(key: string): unknown }) {
  const saved = kv.get(restoreOrderKey);
  if (saved === undefined) return undefined;
  const close = Option.getOrNull(decodeClose(saved));
  if (typeof close === "string")
    return { digest: close, fence: undefined, confirmedAttempts: undefined };
  if (
    close?.confirmedAttempts !== undefined &&
    kv.get(reopeningKey) === undefined
  )
    return null;
  // Pause had to replace the imported pilot pointer before Restore could close.
  const source = kv.get("migration:source");
  return Schema.is(ImportSource)(source) && close?.fence !== source.version
    ? close
    : null;
}
