import { Buffer } from "node:buffer";

import { Clock, Effect, Schema } from "effect";

import {
  type Key,
  type Receipt,
  ReleaseError,
  Ticket,
  sameReceipt,
} from "../release/index.ts";
import { bundleDigest, hash } from "./import-site.ts";
import { releaseFailure } from "./release-evidence.ts";
import {
  Bundle,
  Recent,
  type Submission,
  submissionDigest,
} from "./release.ts";
import type { Store } from "./store.ts";

export const headers = { "Cache-Control": "no-store" };
export const error = (status: number) =>
  new Response(null, { status, headers });
export function verified(
  bundle: typeof Bundle.Type,
  expected: typeof Ticket.Type.artifactDigest,
) {
  const html = Buffer.from(bundle.html, "base64");
  const css = bundle.css === null ? null : Buffer.from(bundle.css, "base64");
  if (
    !html.length ||
    html.length + (css?.length ?? 0) > 2097152 ||
    html.toString("base64") !== bundle.html ||
    (css && css.toString("base64") !== bundle.css)
  )
    return;
  if (bundleDigest(html, css) === expected) return { html, css };
  return;
}
export const get = (store: Pick<Store, "get">, key: string) =>
  Effect.tryPromise({ try: () => store.get(key), catch: () => error(503) });
export const read = (obj: { text(): Promise<string> }) =>
  Effect.tryPromise({ try: () => obj.text(), catch: () => error(503) });
export const create = { onlyIf: { etagDoesNotMatch: "*" } } as const;
export const put = (
  store: Pick<Store, "put">,
  ...args: Parameters<Store["put"]>
) =>
  Effect.tryPromise({ try: () => store.put(...args), catch: () => error(503) });
export const load = Effect.fn("gateway.load")(function* (
  store: Pick<Store, "get">,
  expected: typeof Ticket.Type.artifactDigest,
) {
  const stored = yield* get(store, "assets/" + expected);
  if (!stored) return;
  const bundle = yield* Schema.decodeEffect(Schema.fromJsonString(Bundle))(
    yield* read(stored),
  );
  return verified(bundle, expected);
});
export const readTicket = Effect.fn("gateway.ticket")(function* (
  store: Store,
  key: typeof Key.Type,
) {
  const item = yield* get(store, "previews/" + key);
  if (!item) return error(404);
  const ticket = yield* Schema.decodeEffect(Schema.fromJsonString(Ticket))(
    yield* read(item),
  );
  if (ticket.key !== key) return error(503);
  return ticket.expires <= (yield* Clock.currentTimeMillis)
    ? error(410)
    : ticket;
});
export const reservationPath = (
  scope: typeof Submission.Type,
  digest: typeof Ticket.Type.artifactDigest,
) => "automatic/" + hash(scope + digest);
export const recentCodec = Schema.fromJsonString(Recent);
export const recent = Effect.fn("gateway.recent")(function* (store: Store) {
  const item = yield* get(store, "receipts");
  const entries = item
    ? yield* Schema.decodeEffect(recentCodec)(yield* read(item), {
        onExcessProperty: "error",
      })
    : [];
  const now = yield* Clock.currentTimeMillis;
  return { entries: entries.filter((r) => r.expires > now), etag: item?.etag };
});
export const sameTicket = (a: typeof Ticket.Type, b: typeof Ticket.Type) =>
  a.key === b.key &&
  a.artifactDigest === b.artifactDigest &&
  a.expires === b.expires;
export const validateReceipt = Effect.fn("gateway.validateReceipt")(function* (
  store: Store,
  r: typeof Receipt.Type,
) {
  const ticket = yield* readTicket(store, r.key);
  if (ticket instanceof Response) {
    if (ticket.status === 404)
      return yield* ReleaseError.make({ reason: "preview-missing" });
    if (ticket.status === 410)
      return yield* ReleaseError.make({ reason: "preview-expired" });
    return yield* ReleaseError.make({ reason: "unavailable" });
  }
  if (!sameTicket(ticket, r))
    return yield* ReleaseError.make({ reason: "receipt-mismatch" });
  const matches = (yield* recent(store)).entries.filter(
    (x) => x.key === r.key && x.head === r.head,
  );
  const known = matches[0];
  if (!known || matches.length !== 1 || !sameReceipt(known, r))
    return yield* ReleaseError.make({ reason: "receipt-mismatch" });
  const reserved = yield* get(
    store,
    reservationPath(submissionDigest(r), r.artifactDigest),
  );
  if (
    !reserved ||
    !sameTicket(
      yield* Schema.decodeEffect(Schema.fromJsonString(Ticket))(
        yield* read(reserved),
      ),
      ticket,
    )
  )
    return yield* ReleaseError.make({ reason: "receipt-mismatch" });
  if (!(yield* load(store, r.artifactDigest)))
    return yield* ReleaseError.make({ reason: "unavailable" });
  if (r.expires <= (yield* Clock.currentTimeMillis))
    return yield* ReleaseError.make({ reason: "preview-expired" });
}, Effect.mapError(releaseFailure));
