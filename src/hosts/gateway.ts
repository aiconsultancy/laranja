import { Buffer } from "node:buffer";
import { createHash, randomBytes } from "node:crypto";

import { Schema, Clock, Effect } from "effect";

import { verifier } from "./access.ts";
import { dashboard } from "./dashboard.ts";
import { mcp } from "./mcp.ts";
import {
  type Submission,
  submissionDigest,
  Recent,
  type Receipt,
  Bundle,
  type Command,
  type Lookup,
  WireCommand,
  State,
  Ticket,
  Key,
} from "./release.ts";

export interface Store {
  head(key: string): Promise<{ etag: string } | null>;
  get(key: string): Promise<{ etag: string; text(): Promise<string> } | null>;
  put(
    key: string,
    value: string,
    options: { onlyIf: { etagMatches: string } | { etagDoesNotMatch: "*" } },
  ): Promise<unknown>;
}
interface Bindings {
  STORE: Store;
  ACCESS_POLICY: string;
}
const headers = { "Cache-Control": "no-store" };
const error = (status: number) => new Response(null, { status, headers });
const json = (value: unknown) =>
  Response.json(value, {
    headers: {
      ...headers,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
const create = { onlyIf: { etagDoesNotMatch: "*" } } as const;
const hash = (value: string | Uint8Array) =>
  createHash("sha256").update(value).digest("hex");
function verified(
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
  const manifest =
    "index.html " +
    hash(html) +
    "\n" +
    (css ? "styles.css " + hash(css) + "\n" : "");
  if (hash(manifest) === expected) return { html, css };
  return;
}
const get = (store: Store, key: string) =>
  Effect.tryPromise({ try: () => store.get(key), catch: () => error(503) });
const put = (store: Store, ...args: Parameters<Store["put"]>) =>
  Effect.tryPromise({ try: () => store.put(...args), catch: () => error(503) });
const read = (obj: { text(): Promise<string> }) =>
  Effect.tryPromise({ try: () => obj.text(), catch: () => error(503) });
const load = Effect.fn("gateway.load")(function* (
  store: Store,
  expected: typeof Ticket.Type.artifactDigest,
) {
  const stored = yield* get(store, "assets/" + expected);
  if (!stored) return;
  const bundle = yield* Schema.decodeEffect(Schema.fromJsonString(Bundle))(
    yield* read(stored),
  );
  return verified(bundle, expected);
});
const readTicket = Effect.fn("gateway.ticket")(function* (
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
const readState = Effect.fn("gateway.state")(function* (store: Store) {
  const item = yield* get(store, "release");
  const state = item
    ? yield* Schema.decodeEffect(Schema.fromJsonString(State))(
        yield* read(item),
      )
    : State.make({
        generation: State.fields.generation.make(0),
        current: null,
        previous: null,
      });
  return { state, etag: item?.etag };
});
const reservationPath = (
  scope: typeof Submission.Type,
  digest: typeof Ticket.Type.artifactDigest,
) => "automatic/" + hash(scope + digest);
// Reserve the random URL before publishing. A retry can finish an interrupted write.
const reserve = Effect.fn("gateway.reserve")(function* (
  store: Store,
  scope: typeof Submission.Type,
  fresh: typeof Ticket.Type,
) {
  const path = reservationPath(scope, fresh.artifactDigest);
  const existing = yield* get(store, path);
  const codec = Schema.fromJsonString(Ticket);
  if (existing) {
    const previous = yield* Schema.decodeEffect(codec)(yield* read(existing));
    if (previous.artifactDigest !== fresh.artifactDigest)
      return yield* Effect.fail(error(503));
    if (previous.expires > (yield* Clock.currentTimeMillis)) return previous;
  }
  const body = yield* Schema.encodeEffect(codec)(fresh);
  if (
    yield* put(
      store,
      path,
      body,
      existing ? { onlyIf: { etagMatches: existing.etag } } : create,
    )
  )
    return fresh;
  const winner = yield* get(store, path);
  if (!winner) return yield* Effect.fail(error(409));
  const ticket = yield* Schema.decodeEffect(codec)(yield* read(winner));
  if (
    ticket.artifactDigest !== fresh.artifactDigest ||
    ticket.expires <= (yield* Clock.currentTimeMillis)
  )
    return yield* Effect.fail(error(409));
  return ticket;
});
const stage = Effect.fn("gateway.stage")(function* (
  store: Store,
  cmd: Extract<typeof Command.Type, { action: "preview" }>,
) {
  const { html, css, artifactDigest } = cmd;
  if (!verified(cmd, artifactDigest)) return error(400);
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Bundle))({
    html,
    css,
  });
  yield* put(store, "assets/" + artifactDigest, body, create);
  if (!(yield* load(store, artifactDigest))) return error(503);
  const fresh = yield* Schema.decodeEffect(Ticket)({
    key: randomBytes(16).toString("hex"),
    artifactDigest,
    expires: (yield* Clock.currentTimeMillis) + 86400000,
  });
  const ticket = cmd.submission
    ? yield* reserve(store, cmd.submission, fresh)
    : fresh;
  const data = yield* Schema.encodeEffect(Schema.fromJsonString(Ticket))(
    ticket,
  );
  if (!(yield* put(store, "previews/" + ticket.key, data, create))) {
    if (!cmd.submission) return error(409);
    const saved = yield* readTicket(store, ticket.key);
    if (saved instanceof Response) return saved;
    if (
      saved.artifactDigest !== ticket.artifactDigest ||
      saved.expires !== ticket.expires
    )
      return error(409);
  }
  return json(ticket);
});
const codec = Schema.fromJsonString(Recent);
const recent = Effect.fn("gateway.recent")(function* (store: Store) {
  const item = yield* get(store, "receipts");
  const entries = item
    ? yield* Schema.decodeEffect(codec)(yield* read(item), {
        onExcessProperty: "error",
      })
    : [];
  const now = yield* Clock.currentTimeMillis;
  return { entries: entries.filter((r) => r.expires > now), etag: item?.etag };
});
const sameTicket = (a: typeof Ticket.Type, b: typeof Ticket.Type) =>
  a.key === b.key &&
  a.artifactDigest === b.artifactDigest &&
  a.expires === b.expires;
const active = Effect.fn("gateway.active")(function* (store: Store) {
  const { entries } = yield* recent(store);
  return yield* Effect.filter(
    entries,
    (r) =>
      readTicket(store, r.key).pipe(
        Effect.map((t) => !(t instanceof Response) && sameTicket(t, r)),
      ),
    { concurrency: 4 },
  );
});
const lookup = Effect.fn("gateway.lookup")(function* (
  store: Store,
  query: typeof Lookup.Type,
) {
  const { submission, artifactDigest } = query;
  const item = yield* get(store, reservationPath(submission, artifactDigest));
  if (!item) return json(null);
  const reserved = yield* Schema.decodeEffect(Schema.fromJsonString(Ticket))(
    yield* read(item),
  );
  if (reserved.artifactDigest !== artifactDigest) return error(503);
  if (reserved.expires <= (yield* Clock.currentTimeMillis)) return json(null);
  const ticket = yield* readTicket(store, reserved.key);
  if (ticket instanceof Response)
    return ticket.status === 404 ? json(null) : ticket;
  if (!sameTicket(ticket, reserved)) return error(503);
  const asset = yield* Effect.tryPromise({
    try: () => store.head("assets/" + artifactDigest),
    catch: () => error(503),
  });
  return json(asset ? ticket : null);
});
const record = Effect.fn("gateway.record")(function* (
  store: Store,
  r: typeof Receipt.Type,
) {
  const ticket = yield* readTicket(store, r.key);
  if (ticket instanceof Response) return ticket;
  const scope = submissionDigest(r);
  const reservation = yield* get(
    store,
    reservationPath(scope, r.artifactDigest),
  );
  if (!reservation || !sameTicket(ticket, r)) return error(409);
  const reserved = yield* Schema.decodeEffect(Schema.fromJsonString(Ticket))(
    yield* read(reservation),
  );
  if (!sameTicket(ticket, reserved)) return error(409);
  const { entries, etag } = yield* recent(store);
  const existing = entries.find((x) => x.key === r.key && x.head === r.head);
  if (existing)
    return existing.changeId === r.changeId &&
      existing.version === r.version &&
      existing.root === r.root &&
      existing.proposalDigest === r.proposalDigest &&
      sameTicket(existing, r)
      ? json(ticket)
      : error(409);
  const body = yield* Schema.encodeEffect(codec)([r, ...entries].slice(0, 12));
  const saved = yield* put(
    store,
    "receipts",
    body,
    etag === undefined ? create : { onlyIf: { etagMatches: etag } },
  );
  return saved ? json(ticket) : error(409);
});
const run = Effect.fn("gateway.run")(function* (
  store: Store,
  cmd: typeof WireCommand.Type,
) {
  if (cmd.action === "lookup") return yield* lookup(store, cmd);
  if (cmd.action === "record") return yield* record(store, cmd.receipt);
  if (cmd.action === "preview") return yield* stage(store, cmd);
  const { state, etag } = yield* readState(store);
  if (cmd.action === "status") return json(state);
  if (cmd.generation !== state.generation) return error(409);
  const ticket =
    cmd.action === "promote" ? yield* readTicket(store, cmd.key) : null;
  if (ticket instanceof Response) return ticket;
  const current = ticket ? ticket.artifactDigest : state.previous;
  if (!current || current === state.current) return error(409);
  if (!(yield* load(store, current))) return error(503);
  const next = yield* Schema.decodeEffect(State)({
    generation: state.generation + 1,
    current,
    previous: ticket ? state.current : null,
  });
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(State))(next);
  const result = yield* put(
    store,
    "release",
    body,
    etag === undefined ? create : { onlyIf: { etagMatches: etag } },
  );
  return result ? json(next) : error(409);
});
function route(path: string) {
  const parts = path.split("/");
  const preview =
    parts.length === 4 && parts[1] === "p" && Schema.is(Key)(parts[2])
      ? parts[2]
      : null;
  const file = parts.at(-1);
  if (
    (!preview && parts.length !== 2) ||
    (file !== "" && file !== "index.html" && file !== "styles.css")
  )
    return;
  return { preview, css: file === "styles.css" };
}
const serve = Effect.fn("gateway.serve")(function* (
  store: Store,
  target: NonNullable<ReturnType<typeof route>>,
) {
  const { preview, css } = target;
  const ticket = preview ? yield* readTicket(store, preview) : null;
  if (ticket instanceof Response) return ticket;
  const digest = ticket
    ? ticket.artifactDigest
    : (yield* readState(store)).state.current;
  if (!digest) return error(404);
  const bundle = yield* load(store, digest);
  if (!bundle) return error(503);
  const bytes = css ? bundle.css : bundle.html;
  if (!bytes) return error(404);
  return new Response(new Uint8Array(bytes), {
    headers: {
      ...headers,
      "Content-Type": css
        ? "text/css; charset=utf-8"
        : "text/html; charset=utf-8",
      "Content-Security-Policy":
        "default-src 'none'; style-src 'self' 'unsafe-inline'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'; sandbox allow-same-origin",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      "Cross-Origin-Resource-Policy": "same-origin",
      ...(preview ? { "X-Robots-Tag": "noindex" } : {}),
    },
  });
});
export function gateway(authorize: ReturnType<typeof verifier>) {
  const commandRequest = Effect.fn("gateway.command")(function* (
    request: Request,
    env: Bindings,
  ) {
    if (request.method !== "POST") return error(404);
    if (request.headers.get("X-Laranja-Command") !== "1") return error(403);
    const { allowed } = yield* authorize(env.ACCESS_POLICY, request);
    const size = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size <= 0 || size > 3000000)
      return error(413);
    const command = Schema.decodeOption(Schema.fromJsonString(WireCommand))(
      yield* read(request),
      { onExcessProperty: "error" },
    );
    if (command._tag === "None") return error(400);
    if (!allowed(command.value.action)) return error(403);
    return yield* run(env.STORE, command.value);
  });
  const workspace = Effect.fn("gateway.workspace")(function* (
    request: Request,
    env: Bindings,
    path: string,
  ) {
    const { principal, allowed } = yield* authorize(env.ACCESS_POLICY, request);
    if (path === "/p/identity" && request.method === "GET")
      return json({
        principal,
        read: allowed("read"),
        publish: allowed("preview"),
      });
    if (!allowed("read")) return error(403);
    if (path === "/p/mcp") return yield* mcp(request, active(env.STORE));
    if (request.method !== "GET") return error(405);
    const entries = yield* active(env.STORE);
    return path === "/p/receipts" ? json(entries) : dashboard(entries);
  });
  const handle = Effect.fn("gateway.request")(function* (
    request: Request,
    env: Bindings,
  ) {
    const path = new URL(request.url).pathname;
    if (["/p/", "/p/mcp", "/p/identity", "/p/receipts"].includes(path))
      return yield* workspace(request, env, path);
    if (request.method === "GET") {
      const target = route(path);
      if (!target) return error(404);
      if (target.preview) {
        const { allowed } = yield* authorize(env.ACCESS_POLICY, request);
        if (!allowed("read")) return error(403);
      }
      return yield* serve(env.STORE, target);
    }
    return path === "/_release"
      ? yield* commandRequest(request, env)
      : error(404);
  });
  return {
    fetch(request: Request, env: Bindings) {
      return Effect.runPromise(
        handle(request, env).pipe(
          Effect.catch((e) =>
            Effect.succeed(e instanceof Response ? e : error(503)),
          ),
        ),
      );
    },
  };
}
export default gateway(verifier());
