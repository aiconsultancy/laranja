import { Buffer } from "node:buffer";
import { randomBytes } from "node:crypto";

import { Schema, Clock, DateTime, Effect, Layer } from "effect";

import {
  Evidence,
  EvidenceId,
  initialState,
  Key,
  Receipt,
  type Registration,
  ReleaseChecks,
  ReleaseCommand,
  ReleaseError,
  State,
  Ticket,
  decodeFence,
  decideRelease,
  isCurrentWithEvidence,
  promotionOffer,
  requireCurrentGeneration,
  sameReceipt,
} from "../release/index.ts";
import { verifier } from "./access.ts";
import { coordinateChange } from "./change-coordinator.ts";
import {
  dashboard,
  comparisonPage,
  comparisonError,
  dashboardEntries,
  releaseError,
  importError,
  importSuccess,
} from "./dashboard.ts";
import { commandBody, form } from "./gateway-input.ts";
import {
  gatewayVersionBinding,
  GatewayVersionReply,
  Version,
} from "./gateway-version.ts";
import {
  GithubRepository,
  makeGithubSource,
  type fetchSite,
  type ImportPreviewInput,
} from "./github-site.ts";
import {
  blockedPromotion,
  handoverPreview,
  type Handover,
} from "./handover.ts";
import {
  ChangeQuery,
  ChangeWrite,
  ChangeDecision,
  comparisonReply,
} from "./hosted-change.ts";
import {
  bundleDigest,
  hash,
  ImportProblem,
  invalidImport,
  prepareSite,
  sourceId,
  sourcePath,
} from "./import-site.ts";
import { mcp } from "./mcp.ts";
import { projectConfig } from "./project-config.ts";
import { projectRoute, projectSession } from "./project-route.ts";
import {
  type Submission,
  submissionDigest,
  Recent,
  Bundle,
  Command,
  type Lookup,
  WireCommand,
} from "./release.ts";
import { runnerControl, runnerRoute } from "./runner.ts";
import type { Store } from "./store.ts";
export type { Store } from "./store.ts";
interface Bindings {
  STORE: Store;
  ACCESS_POLICY: string;
  [gatewayVersionBinding]?: unknown;
  GITHUB_IMPORT_TOKEN?: unknown;
}
const GatewayVersionMetadata = Schema.Struct({ id: Version });
const headers = { "Cache-Control": "no-store" };
const error = (status: number) => new Response(null, { status, headers });
const getMethodError = () =>
  new Response(null, {
    status: 405,
    headers: { ...headers, Allow: "GET" },
  });
const isImportProblem = Schema.is(ImportProblem);
const importStatus = (cause: unknown) =>
  cause instanceof Response || isImportProblem(cause) ? cause.status : 503;
const json = (value: unknown) =>
  Response.json(value, {
    headers: {
      ...headers,
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
const create = { onlyIf: { etagDoesNotMatch: "*" } } as const;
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
  if (bundleDigest(html, css) === expected) return { html, css };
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
const decodeState = Schema.decodeEffect(Schema.fromJsonString(State), {
  onExcessProperty: "error",
});
const readRelease = Effect.fn("gateway.readRelease")(function* (store: Store) {
  const item = yield* get(store, "release");
  if (!item) return null;
  if (item.size > 65536) return yield* Effect.fail(error(503));
  const bytes = yield* Effect.tryPromise({
    try: () => item.arrayBuffer(),
    catch: () => error(503),
  });
  const body = yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => error(503),
  });
  return { body, etag: item.etag };
});
const readState = Effect.fn("gateway.state")(function* (store: Store) {
  const item = yield* readRelease(store);
  if (!item) return { state: initialState, etag: undefined };
  const state = yield* decodeState(item.body).pipe(
    Effect.catchTag("SchemaError", () =>
      decodeFence(item.body).pipe(Effect.andThen(Effect.fail(error(409)))),
    ),
  );
  return { state, etag: item.etag };
});
const servingDigest = Effect.fn("gateway.servingDigest")(function* (
  store: Store,
) {
  const item = yield* readRelease(store);
  if (!item) return null;
  const { body } = item;
  const state = yield* decodeState(body).pipe(
    Effect.catchTag("SchemaError", () =>
      Effect.map(decodeFence(body), (fence) => fence.pointer),
    ),
  );
  return state.current;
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
  return ticket;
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
  if (existing) return sameReceipt(existing, r) ? json(ticket) : error(409);
  const body = yield* Schema.encodeEffect(codec)([r, ...entries].slice(0, 12));
  const saved = yield* put(
    store,
    "receipts",
    body,
    etag === undefined ? create : { onlyIf: { etagMatches: etag } },
  );
  return saved ? json(ticket) : error(409);
});
const evidenceCodec = Schema.fromJsonString(Evidence);
type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
const canReadReleaseView = ({ allowed }: Actor) =>
  allowed("read") && allowed("status");
const evidencePath = (id: typeof EvidenceId.Type) => "verified/" + id;
const isReleaseError = Schema.is(ReleaseError);
const releaseFailure = (cause: unknown) =>
  isReleaseError(cause) ? cause : ReleaseError.make({ reason: "unavailable" });
const releaseStatus = {
  "stale-generation": 409,
  "verifier-not-independent": 403,
  "evidence-missing": 412,
  "evidence-mismatch": 412,
  "preview-missing": 404,
  "preview-expired": 410,
  "receipt-mismatch": 412,
  "already-current": 409,
  "no-rollback-target": 409,
  unavailable: 503,
} satisfies Record<ReleaseError["reason"], number>;
const readEvidence = Effect.fn("gateway.readEvidence")(function* (
  store: Store,
  id: typeof EvidenceId.Type,
) {
  const item = yield* get(store, evidencePath(id));
  if (!item) return yield* ReleaseError.make({ reason: "evidence-missing" });
  const body = yield* read(item);
  if (hash(body) !== id)
    return yield* ReleaseError.make({ reason: "unavailable" });
  return yield* Schema.decodeEffect(evidenceCodec)(body, {
    onExcessProperty: "error",
  });
}, Effect.mapError(releaseFailure));
const validateReceipt = Effect.fn("gateway.validateReceipt")(function* (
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
// This expiring index only discovers evidence. Promotion still validates the
// immutable proof and active receipt against the current actor and generation.
const offerPath = (
  receipt: typeof Receipt.Type,
  generation: typeof State.Type.generation,
) =>
  "automatic/offers/" + hash([receipt.key, receipt.head, generation].join("/"));
const register = Effect.fn("gateway.register")(function* (
  store: Store,
  cmd: typeof Registration.Type,
  actor: Actor,
) {
  yield* validateReceipt(store, cmd.receipt);
  const body = yield* Schema.encodeEffect(evidenceCodec)({
    ...cmd,
    verifier: actor.principal,
  });
  const evidence = EvidenceId.make(hash(body));
  if (!(yield* put(store, evidencePath(evidence), body, create)))
    yield* readEvidence(store, evidence);
  const path = offerPath(cmd.receipt, cmd.generation);
  const prior = yield* get(store, path);
  if (!prior || (yield* read(prior)) !== evidence) {
    const indexed = yield* put(
      store,
      path,
      evidence,
      prior ? { onlyIf: { etagMatches: prior.etag } } : create,
    );
    if (!indexed) {
      const winner = yield* get(store, path);
      if (!winner || (yield* read(winner)) !== evidence) return error(409);
    }
  }
  return json({ evidence });
});
const releaseChecks = (store: Store) =>
  Layer.succeed(ReleaseChecks, {
    evidence: (id) => readEvidence(store, id),
    validateReceipt: (receipt) => validateReceipt(store, receipt),
    verifyArtifact: (digest) =>
      load(store, digest).pipe(
        Effect.map((bundle) => bundle !== undefined),
        Effect.mapError(releaseFailure),
      ),
  });
const run = Effect.fn("gateway.run")(
  function* (store: Store, cmd: typeof WireCommand.Type, actor: Actor) {
    if (!actor.allowed(cmd.action)) return error(403);
    if (cmd.action === "lookup") return yield* lookup(store, cmd);
    if (cmd.action === "record") return yield* record(store, cmd.receipt);
    if (cmd.action === "preview") {
      const ticket = yield* stage(store, cmd);
      return ticket instanceof Response ? ticket : json(ticket);
    }
    const { state, etag } = yield* readState(store);
    if (cmd.action === "status") return json(state);
    if (cmd.action === "register") {
      yield* requireCurrentGeneration(state, cmd.generation);
      return yield* register(store, cmd, actor);
    }
    const next = yield* decideRelease(state, cmd, actor).pipe(
      Effect.provide(releaseChecks(store)),
    );
    const body = yield* Schema.encodeEffect(Schema.fromJsonString(State))(next);
    const result = yield* put(
      store,
      "release",
      body,
      etag === undefined ? create : { onlyIf: { etagMatches: etag } },
    );
    return result ? next : error(409);
  },
  Effect.mapError((cause) =>
    isReleaseError(cause) ? error(releaseStatus[cause.reason]) : cause,
  ),
);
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
  const digest = ticket ? ticket.artifactDigest : yield* servingDigest(store);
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
const readHandover = Effect.fn("gateway.handover")(function* (
  store: Store,
  actor: Actor,
  endpoint: URL,
) {
  const entries = yield* active(store);
  const { state } = yield* readState(store);
  const canPromote = actor.allowed("promote");
  const offer = Effect.fn("gateway.offer")(
    function* (receipt: typeof Receipt.Type) {
      if (isCurrentWithEvidence(state, receipt.artifactDigest))
        return blockedPromotion("already-current");
      const index = yield* get(store, offerPath(receipt, state.generation));
      if (!index) return blockedPromotion("evidence-missing");
      const id = yield* Schema.decodeEffect(EvidenceId)(yield* read(index));
      const proof = yield* readEvidence(store, id);
      if (
        proof.generation !== state.generation ||
        !sameReceipt(proof.receipt, receipt)
      )
        return blockedPromotion("evidence-mismatch");
      const evidence = { id, candidateHead: proof.candidateHead };
      if (!canPromote)
        return blockedPromotion(
          actor.canVerify(proof.verifier)
            ? "promotion-not-permitted"
            : "verifier-not-independent",
          evidence,
        );
      const promotion = promotionOffer(state, receipt, id, proof, actor);
      return promotion
        ? { evidence, promotion }
        : blockedPromotion("verifier-not-independent", evidence);
    },
    Effect.orElseSucceed(() => blockedPromotion("unavailable")),
  );
  const canRegister = actor.allowed("register");
  const previews = yield* Effect.forEach(
    entries,
    (receipt) =>
      offer(receipt).pipe(
        Effect.map((review) =>
          handoverPreview(receipt, endpoint.origin, review, canRegister),
        ),
      ),
    { concurrency: 4 },
  );
  const rollbackEligible =
    actor.allowed("rollback") &&
    Boolean(state.previous && state.previousEvidence && state.currentEvidence);
  const result: typeof Handover.Type = {
    previews,
    production: { ...state, rollbackEligible },
    observation: "unknown",
  };
  return result;
});
const runChange = (
  store: Store,
  actor: Actor,
  input: typeof ChangeQuery.Type | typeof ChangeWrite.Type,
) =>
  coordinateChange(store, actor, input, (receipt) =>
    validateReceipt(store, receipt).pipe(
      Effect.mapError((cause) => error(releaseStatus[cause.reason])),
    ),
  );

const changeRequest = Effect.fn("gateway.change")(function* (
  request: Request,
  store: Store,
  actor: Actor,
  html: boolean,
) {
  const url = new URL(request.url);
  if (!actor.changeScope) return error(404);
  if (request.method === "GET") {
    const query = Schema.decodeUnknownOption(ChangeQuery)({
      changeId: url.searchParams.get("changeId"),
    });
    if (query._tag === "None" || url.searchParams.size !== 1) return error(400);
    const view = yield* runChange(store, actor, query.value);
    return html
      ? yield* comparisonPage(
          view,
          yield* projectConfig(store, actor)
            .get({})
            .pipe(Effect.orElseSucceed(() => undefined)),
        )
      : json(comparisonReply(request, view));
  }
  if (request.method !== "POST") return error(405);
  const strict = { onExcessProperty: "error" } as const;
  if (html) {
    const params = yield* form(request, 16384);
    const expected = params.get("expected") ?? "";
    if (params.size !== 6 || !/^[1-9][0-9]*$/.test(expected)) return error(400);
    const reason = params.get("reason")?.replaceAll("\r\n", "\n");
    if (!Schema.is(ChangeDecision.fields.reason)(reason)) return error(422);
    const command = Schema.decodeUnknownOption(ChangeDecision)(
      { ...Object.fromEntries(params), reason, expected: Number(expected) },
      strict,
    );
    if (command._tag === "None") return error(400);
    const result = yield* runChange(store, actor, command.value).pipe(
      Effect.catch((failure) => Effect.succeed(failure)),
    );
    if (result instanceof Response)
      return comparisonError(result.status, command.value.changeId);
    return new Response(null, {
      status: 303,
      headers: {
        ...headers,
        Location:
          "/p/changes?changeId=" + encodeURIComponent(command.value.changeId),
      },
    });
  }
  return yield* changeCommand(request, store, actor);
});
const changeCommand = Effect.fn("gateway.changeCommand")(function* (
  request: Request,
  store: Store,
  actor: Actor,
) {
  const strict = { onExcessProperty: "error" } as const;
  const body = yield* commandBody(request, 128 * 1024);
  const command = Schema.decodeOption(Schema.fromJsonString(ChangeWrite))(
    body,
    strict,
  );
  if (command._tag === "None") return error(400);
  return json(
    comparisonReply(request, yield* runChange(store, actor, command.value)),
  );
});
const submit = Effect.fn("gateway.submit")(function* (
  request: Request,
  store: Store,
  actor: Actor,
) {
  const params = yield* form(request, 1024);
  const parsed = Schema.decodeOption(Schema.fromJsonString(ReleaseCommand))(
    params.get("command") ?? "",
    { onExcessProperty: "error" },
  );
  if (params.size !== 1 || parsed._tag === "None") return error(400);
  const result = yield* run(store, parsed.value, actor);
  if (result instanceof Response) return result;
  return new Response(null, {
    status: 303,
    headers: { ...headers, Location: "/p/" },
  });
});
const sources = Effect.fn("gateway.sources")(function* (
  store: Store,
  entries: typeof Recent.Type,
) {
  const result = new Map<typeof Receipt.Type, typeof GithubRepository.Type>();
  yield* Effect.forEach(
    entries.filter((r) => r.changeId.startsWith("github-")),
    Effect.fn("gateway.source")(
      function* (r: typeof Receipt.Type) {
        const item = yield* get(store, yield* sourcePath(r));
        if (!item) return;
        const repository = yield* Schema.decodeEffect(GithubRepository)(
          yield* read(item),
        );
        if (sourceId(repository, r.root) === r.changeId)
          result.set(r, repository);
      },
      Effect.orElseSucceed(() => undefined),
    ),
    { concurrency: 4, discard: true },
  );
  return result;
});
export function gateway(
  authorize: ReturnType<typeof verifier>,
  source: typeof fetchSite = makeGithubSource(),
) {
  const importPreview = Effect.fn("gateway.importPreview")(function* (
    env: Bindings,
    input: typeof ImportPreviewInput.Type,
  ) {
    const store = env.STORE;
    const { repository, report, html, css } = yield* prepareSite(
      input,
      (repository, root) => source(repository, root, env.GITHUB_IMPORT_TOKEN),
    );
    const ticket = yield* stage(store, {
      action: "preview",
      artifactDigest: bundleDigest(html, css),
      submission: submissionDigest(report),
      html: Buffer.from(html).toString("base64"),
      css: css ? Buffer.from(css).toString("base64") : null,
    });
    if (ticket instanceof Response) return yield* Effect.fail(ticket);
    const receipt = Receipt.make({ ...report, ...ticket });
    const path = yield* sourcePath(receipt);
    if (!(yield* put(store, path, repository, create))) {
      const prior = yield* get(store, path);
      if (!prior || (yield* read(prior)) !== repository)
        return yield* Effect.fail(error(503));
    }
    const result = yield* record(store, receipt);
    if (!result.ok) return yield* Effect.fail(result);
    return { receipt, repository };
  });
  const importRequest = Effect.fn("gateway.importRequest")(
    function* (request: Request, env: Bindings, canImport: boolean) {
      if (request.method !== "POST") return error(405);
      if (!canImport) return error(403);
      const params = yield* form(request, 5 * 1024);
      const repository = params.get("repository");
      const root = params.get("root");
      if (params.size !== 2 || repository === null || root === null)
        return yield* invalidImport();
      const preview = yield* importPreview(env, { repository, root });
      return importSuccess(preview.receipt, preview.repository);
    },
    Effect.catch((cause) =>
      Effect.succeed(
        importError(
          importStatus(cause),
          isImportProblem(cause)
            ? cause.message
            : "The preview could not be saved. Return to the dashboard and try again.",
        ),
      ),
    ),
  );
  const session = (env: Bindings, request: Request, actor: Actor) =>
    projectSession(
      env.STORE,
      actor,
      () =>
        readState(env.STORE).pipe(
          Effect.map((s) => s.state),
          Effect.mapError((e) => (e instanceof Response ? e : error(503))),
        ),
      Effect.fn("project.resume")(function* (query) {
        const policy = env.ACCESS_POLICY;
        const fresh = yield* authorize(policy, request);
        if (!fresh.allowed("read") || fresh.principal !== actor.principal)
          return yield* Effect.fail(error(403));
        const view = yield* runChange(env.STORE, fresh, query);
        // An Access token can expire while reading evidence. Do not deliver a stale grant.
        const delivery = yield* authorize(env.ACCESS_POLICY, request);
        if (
          delivery.principal !== fresh.principal ||
          !delivery.allowed("read") ||
          policy !== env.ACCESS_POLICY
        )
          return yield* Effect.fail(error(403));
        return view;
      }),
    );
  const mcpRequest = (
    request: Request,
    env: Bindings,
    actor: Actor,
    canImport: boolean,
  ) =>
    mcp(
      request,
      active(env.STORE),
      actor.operator
        ? (id) =>
            runnerControl(
              env.STORE,
              actor,
              id ? { action: "request", id } : undefined,
            )
        : undefined,
      canImport
        ? (input) =>
            importPreview(env, input).pipe(
              Effect.map(({ receipt }) => receipt),
              Effect.mapError((cause) =>
                isImportProblem(cause) && cause.reason !== undefined
                  ? cause.reason
                  : error(importStatus(cause)),
              ),
            )
        : undefined,
      canReadReleaseView(actor)
        ? readHandover(env.STORE, actor, new URL(request.url))
        : undefined,
      actor.changeScope
        ? (input) => runChange(env.STORE, actor, input)
        : undefined,
      { allowed: actor.allowed, run: (cmd) => run(env.STORE, cmd, actor) },
      actor.changeScope ? session(env, request, actor) : undefined,
    );
  const commandRequest = Effect.fn("gateway.command")(function* (
    request: Request,
    env: Bindings,
  ) {
    if (request.method !== "POST") return error(404);
    if (request.headers.get("X-Laranja-Command") !== "1") return error(403);
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    const size = Number(request.headers.get("content-length"));
    if (!Number.isSafeInteger(size) || size <= 0 || size > 3000000)
      return error(413);
    const command = Schema.decodeOption(Schema.fromJsonString(WireCommand))(
      yield* read(request),
      { onExcessProperty: "error" },
    );
    if (command._tag === "None") return error(400);
    const result = yield* run(env.STORE, command.value, actor);
    return result instanceof Response ? result : json(result);
  });
  const versionRequest = Effect.fn("gateway.versionRequest")(function* (
    request: Request,
    env: Bindings,
  ) {
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    if (!canReadReleaseView(actor)) return error(403);
    if (request.method !== "GET") return getMethodError();
    const { id } = yield* Schema.decodeUnknownEffect(GatewayVersionMetadata)(
      env[gatewayVersionBinding],
    ).pipe(Effect.mapError(() => error(503)));
    const reply: typeof GatewayVersionReply.Type = { version: id };
    return json(reply);
  });
  const handoverRequest = Effect.fn("gateway.handoverRequest")(function* (
    request: Request,
    env: Bindings,
  ) {
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    if (!canReadReleaseView(actor)) return error(403);
    if (request.method !== "GET") return getMethodError();
    return json(yield* readHandover(env.STORE, actor, new URL(request.url)));
  });
  const changes = Effect.fn("gateway.changes")(function* (
    request: Request,
    env: Bindings,
    html: boolean,
  ) {
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    if (!actor.allowed("read")) return html ? comparisonError(403) : error(403);
    const result = yield* changeRequest(request, env.STORE, actor, html).pipe(
      Effect.catch((failure) => Effect.succeed(failure)),
    );
    return html && result.status >= 400 && !result.body
      ? comparisonError(result.status)
      : result;
  });
  const canPublish = (actor: Actor) =>
    actor.allowed("preview") && actor.allowed("record");
  const projectPaths = ["/p/project", "/p/settings", "/p/events"];
  const displayCheck = (env: Bindings, request: Request, actor: Actor) =>
    actor.changeScope && canReadReleaseView(actor)
      ? session(env, request, actor)
          .evidence.get({})
          .pipe(Effect.orElseSucceed(() => undefined))
      : Effect.succeed(undefined);
  const workspace = Effect.fn("gateway.workspace")(function* (
    request: Request,
    env: Bindings,
    path: string,
  ) {
    const actor = yield* authorize(env.ACCESS_POLICY, request);
    const { principal, allowed } = actor;
    if (path === "/p/identity" && request.method === "GET")
      return json({
        principal,
        read: allowed("read"),
        publish: allowed("preview"),
      });
    if (path === "/p/runner")
      return yield* runnerRoute(request, env.STORE, actor);
    if (!allowed("read")) return error(403);
    if (projectPaths.includes(path))
      return yield* projectRoute(path, request, session(env, request, actor));
    const canImport = canPublish(actor);
    if (path === "/p/import")
      return yield* importRequest(request, env, canImport);
    if (path === "/p/mcp")
      return yield* mcpRequest(request, env, actor, canImport);
    if (path === "/p/" && request.method === "POST") {
      const result = yield* submit(request, env.STORE, actor).pipe(
        Effect.catch((e) =>
          Effect.succeed(e instanceof Response ? e : error(503)),
        ),
      );
      return result.status === 303 ? result : releaseError(result.status);
    }
    if (request.method !== "GET") return error(405);
    if (path === "/p/receipts") return json(yield* active(env.STORE));
    const data = canReadReleaseView(actor)
      ? yield* readHandover(env.STORE, actor, new URL(request.url))
      : yield* active(env.STORE);
    const entries = dashboardEntries(data);
    const runner = actor.operator
      ? yield* runnerControl(env.STORE, actor).pipe(
          Effect.orElseSucceed(() => undefined),
        )
      : undefined;
    return yield* dashboard(data, runner, yield* DateTime.now, {
      canImport,
      changes: Boolean(actor.changeScope),
      check: yield* displayCheck(env, request, actor),
      sources: yield* sources(env.STORE, entries),
    });
  });
  const handle = Effect.fn("gateway.request")(function* (
    request: Request,
    env: Bindings,
  ) {
    const path = new URL(request.url).pathname;
    if (path === "/p/change" || path === "/p/changes")
      return yield* changes(request, env, path === "/p/changes");
    if (path === "/p/handover") return yield* handoverRequest(request, env);
    if (path === "/p/gateway-version")
      return yield* versionRequest(request, env);
    if (
      [
        ...projectPaths,
        "/p/import",
        "/p/runner",
        "/p/",
        "/p/mcp",
        "/p/identity",
        "/p/receipts",
      ].includes(path)
    )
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
        { signal: request.signal },
      );
    },
  };
}
export default gateway(verifier());
