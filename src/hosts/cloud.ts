import { randomBytes } from "node:crypto";

import {
  Clock,
  Option,
  Redacted,
  Config,
  Context,
  Effect,
  Layer,
  Schedule,
  Stream,
  Schema,
} from "effect";
import {
  Headers,
  HttpClient,
  HttpClientRequest as Req,
  type HttpClientResponse,
  FetchHttpClient,
} from "effect/http";

import {
  type BuildReceipt,
  Hosted,
  WorkerName,
  PlanError,
} from "../preview-plan/index.ts";
import { sha, type Asset } from "./build.ts";
import {
  anonymousProbes,
  CandidateCheckpoint,
  CandidateSubdomainDisabled,
  CandidateViewer,
  withCandidateCheck,
} from "./candidate-check.ts";
import type { Version } from "./gateway-version.ts";
import type { ImportPreviewInput } from "./github-site.ts";
import { Handover } from "./handover.ts";
import { historyHeader, previewHeader } from "./hosted-change.ts";
import { importRequest, readImportPreview } from "./import-preview-client.ts";
import { bundleDigest } from "./import-site.ts";
import { account, Bucket, Resources } from "./platform-receipts.ts";
import { type HistoryQuery, ReleaseHistory } from "./release-history.ts";
import { Origin } from "./release-origin.ts";
import {
  type Command,
  WireCommand,
  Ticket,
  State,
  type Report,
  type Receipt,
  Registered,
  type Registration,
  type Bundle,
  submissionDigest,
  Recent,
  previewList,
} from "./release.ts";
import { SelfManifest, type loadPair } from "./self-build.ts";
import { observeVersion, readGatewayVersion } from "./verify-self.ts";

export { account, Bucket, Resources } from "./platform-receipts.ts";

type Target = typeof Hosted.Type;
const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
const Domain = Schema.Struct({
  result: Schema.Struct({
    subdomain: Schema.String.check(Schema.isPattern(/^[a-z0-9-]+$/)),
  }),
});
const Success = Schema.Struct({ success: Schema.Literal(true) });
const Ownership = Schema.Struct({
  result: Schema.Struct({ tags: Schema.Array(Schema.String) }),
});
const Missing = Schema.Struct({
  success: Schema.Literal(false),
  errors: Schema.NonEmptyArray(Schema.Struct({ code: Schema.Literal(10007) })),
});

interface Session {
  readonly target: Target;
  readonly upload: (bytes: Buffer) => Effect.Effect<void, PlanError>;
  readonly enable: Effect.Effect<void, PlanError>;
  readonly verify: (files: readonly Asset[]) => Effect.Effect<void, PlanError>;
  readonly remove: Effect.Effect<void, PlanError>;
}

export class Provider extends Context.Service<
  Provider,
  {
    readonly connect: Effect.Effect<Session, PlanError>;
  }
>()("laranja/hosts/Provider") {}

const verify = (
  client: HttpClient.HttpClient,
  url: Target["url"],
  files: readonly Asset[],
) =>
  Effect.forEach(
    files,
    (file) =>
      Effect.gen(function* () {
        const response = yield* client.get(
          url + (file.name === "index.html" ? "" : file.name),
        );
        const observed = yield* response.arrayBuffer;
        if (response.status !== 200) return yield* Effect.fail("propagating");
        if (sha(new Uint8Array(observed)) !== sha(file.bytes))
          return yield* failed("verify");
      }).pipe(Effect.timeout("6 seconds")),
    { discard: true },
  ).pipe(
    Effect.retry({
      while: (error) => !Schema.is(PlanError)(error),
      times: 8,
      schedule: Schedule.spaced("2 seconds"),
    }),
    Effect.timeout("45 seconds"),
    Effect.mapError(() => failed("verify")),
  );

type Method = "GET" | "PUT" | "POST" | "DELETE";
const connect = Effect.fn("cloud.connect")(function* (
  client: HttpClient.HttpClient,
) {
  const config = yield* Config.all({
    account: Config.schema(account, "CLOUDFLARE_ACCOUNT_ID"),
    token: Config.Redacted("CLOUDFLARE_API_TOKEN"),
  }).pipe(Effect.mapError(() => failed("cloud")));
  const base =
    "https://api.cloudflare.com/client/v4/accounts/" +
    config.account +
    "/workers";
  const api = (path: string, method: Method, body?: FormData | string) =>
    Effect.gen(function* () {
      let request = Req.make(method)(base + path).pipe(
        Req.bearerToken(config.token),
      );
      if (typeof body === "string")
        request = Req.bodyText(request, body, "application/json");
      else if (body) request = Req.bodyFormData(request, body);
      const response = yield* client.execute(request);
      const data = yield* response.json;
      return {
        data,
        status: response.status,
        ok:
          response.status >= 200 &&
          response.status < 300 &&
          Schema.is(Success)(data),
      };
    }).pipe(
      Effect.timeout("20 seconds"),
      Effect.mapError(() => failed("publish")),
    );
  const requireSuccess = (
    path: string,
    method: Method,
    body?: FormData | string,
  ) =>
    api(path, method, body).pipe(
      Effect.flatMap((r) =>
        r.ok ? Effect.void : Effect.fail(failed("publish")),
      ),
    );
  const info = yield* api("/subdomain", "GET").pipe(
    Effect.mapError(() => failed("cloud")),
  );
  if (!info.ok || !Schema.is(Domain)(info.data)) return yield* failed("cloud");
  const worker = WorkerName.make("laranja-" + randomBytes(16).toString("hex"));
  const path = "/scripts/" + worker;
  const settings = api(path + "/script-settings", "GET");
  const tag = "laranja-preview-" + randomBytes(16).toString("hex");
  const previous = yield* settings;
  if (previous.status !== 404 || !Schema.is(Missing)(previous.data))
    return yield* failed("publish");
  const ownership = Effect.gen(function* () {
    const current = yield* settings;
    if (current.status === 404 && Schema.is(Missing)(current.data))
      return "absent";
    if (current.status === 429 || current.status >= 500)
      return yield* failed("publish");
    if (
      !current.ok ||
      !Schema.is(Ownership)(current.data) ||
      !current.data.result.tags.includes(tag)
    )
      return yield* failed("cleanup");
    return "owned";
  });
  const remove = Effect.gen(function* () {
    if ((yield* ownership) === "absent") return;
    const deletion = yield* api(path, "DELETE");
    if (
      !deletion.ok &&
      deletion.status !== 429 &&
      deletion.status < 500 &&
      deletion.status !== 404
    )
      return yield* failed("cleanup");
    if ((yield* ownership) !== "absent") return yield* failed("publish");
  }).pipe(
    Effect.retry({
      times: 2,
      while: (error) => error.phase === "publish",
      schedule: Schedule.spaced("1 second"),
    }),
    Effect.mapError(() => failed("cleanup")),
  );
  const target = Hosted.make({
    worker,
    url: Hosted.fields.url.make(
      "https://" + worker + "." + info.data.result.subdomain + ".workers.dev/",
    ),
  });
  return {
    target,
    upload: (bytes: Buffer) => {
      const form = new FormData();
      form.set(
        "metadata",
        new Blob(
          [
            '{"main_module":"worker.mjs","bindings":[],"compatibility_date":"2025-01-01","tags":["' +
              tag +
              '"]}',
          ],
          { type: "application/json" },
        ),
      );
      form.set(
        "worker.mjs",
        new Blob([new Uint8Array(bytes)], {
          type: "application/javascript+module",
        }),
        "worker.mjs",
      );
      return requireSuccess(path, "PUT", form);
    },
    enable: ownership.pipe(
      Effect.flatMap((state) =>
        state === "owned"
          ? requireSuccess(
              path + "/subdomain",
              "POST",
              '{"enabled":true,"previews_enabled":false}',
            )
          : Effect.fail(failed("publish")),
      ),
    ),
    verify: (files: readonly Asset[]) => verify(client, target.url, files),
    remove,
  } satisfies Session;
});
export const provider = Layer.effect(
  Provider,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    return Provider.of({ connect: connect(client) });
  }),
);
const transport = FetchHttpClient.layer.pipe(
  Layer.provide(
    Layer.succeed(FetchHttpClient.RequestInit, {
      redirect: "error",
      credentials: "omit",
      cache: "no-store",
    }),
  ),
);
export const cloud = provider.pipe(Layer.provide(transport));
export { Origin } from "./release-origin.ts";
const bad = () => failed("release");
const denied = () => failed("access");
const credentials = Effect.fn("release.credentials")(function* () {
  const jwt = yield* Config.option(Config.Redacted("LARANJA_ACCESS_JWT"));
  const id = yield* Config.option(Config.Redacted("LARANJA_CLIENT_ID"));
  const secret = yield* Config.option(Config.Redacted("LARANJA_CLIENT_SECRET"));
  if (Option.isSome(jwt) && Option.isNone(id) && Option.isNone(secret)) {
    const value = Redacted.value(jwt.value);
    if (!/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+$/.test(value))
      return yield* denied();
    return Req.setHeader("Cookie", "CF_Authorization=" + value);
  }
  if (Option.isNone(jwt) && Option.isSome(id) && Option.isSome(secret)) {
    const client = Redacted.value(id.value),
      key = Redacted.value(secret.value);
    if (!/^[a-zA-Z0-9_-]+\.access$/.test(client) || !key)
      return yield* denied();
    return Req.setHeaders({
      "CF-Access-Client-Id": client,
      "CF-Access-Client-Secret": key,
    });
  }
  return yield* denied();
});
export const publicSiteClient = Effect.map(HttpClient.HttpClient, (client) =>
  HttpClient.withScope(client),
);
export const gatewayConnection = Effect.fn("release.connection")(function* () {
  const origin = yield* Config.schema(Origin, "LARANJA_ORIGIN");
  const authenticate = yield* credentials();
  const client = yield* HttpClient.HttpClient;
  const protectedClient = HttpClient.mapRequest(client, authenticate);
  const publicSite = yield* publicSiteClient;
  return { origin, client, protectedClient, publicSite };
});
// Only replay reads. Even an error response can follow a committed write.
const gatewayRead = <E>(
  read: Effect.Effect<HttpClientResponse.HttpClientResponse, E>,
) =>
  Effect.repeat(read, {
    times: 2,
    schedule: Schedule.spaced("250 millis"),
    while: (response: HttpClientResponse.HttpClientResponse) =>
      response.status === 500
        ? response.text.pipe(
            Effect.map((body) => body.trim() === "error code: 1104"),
            Effect.orElseSucceed(() => false),
          )
        : false,
  });
const checkSite = Effect.fn("release.verify")(function* (
  client: HttpClient.HttpClient,
  url: string,
  expected: typeof Ticket.Type.artifactDigest,
) {
  const html = yield* client.get(url).pipe(gatewayRead);
  const content = yield* html.arrayBuffer;
  const css = yield* client.get(url + "styles.css").pipe(gatewayRead);
  const style = yield* css.arrayBuffer;
  if (html.status !== 200 || (css.status !== 200 && css.status !== 404))
    return yield* bad();
  const digest = bundleDigest(
    new Uint8Array(content),
    css.status === 200 ? new Uint8Array(style) : null,
  );
  if (digest !== expected) return yield* bad();
});
const sendCommand = Effect.fn("release.send")(function* (
  protectedClient: HttpClient.HttpClient,
  origin: typeof Origin.Type,
  command: typeof WireCommand.Type,
) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(WireCommand))(
    command,
  );
  const request = protectedClient.execute(
    Req.post(origin + "/_release").pipe(
      Req.setHeader("X-Laranja-Command", "1"),
      Req.bodyText(body, "application/json"),
    ),
  );
  const response = yield* command.action === "lookup" ||
  command.action === "status"
    ? request.pipe(gatewayRead)
    : request;
  if (response.status === 401 || response.status === 403)
    return yield* denied();
  if (response.status === 409) return yield* failed("conflict");
  if (response.status === 412 || response.status === 410)
    return yield* failed("evidence");
  if (response.status !== 200) return yield* bad();
  return yield* response.json;
});
const previewFailure = (phase: "lookup" | "upload" | "record" | "verify") =>
  Effect.mapError((error: unknown) =>
    Schema.is(PlanError)(error) && error.phase === "access"
      ? error
      : failed(phase),
  );
const exchangePreview = Effect.fn("release.preview")(function* (
  protectedClient: HttpClient.HttpClient,
  origin: typeof Origin.Type,
  command: Extract<typeof Command.Type, { action: "preview" }>,
) {
  const existing = command.submission
    ? yield* sendCommand(protectedClient, origin, {
        action: "lookup",
        artifactDigest: command.artifactDigest,
        submission: command.submission,
      }).pipe(previewFailure("lookup"))
    : null;
  const transfer: "uploaded" | "reused" =
    existing === null ? "uploaded" : "reused";
  const source =
    existing === null
      ? sendCommand(protectedClient, origin, command)
      : Effect.succeed(existing);
  const obtain = source.pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Ticket)),
    Effect.filterOrFail(
      (t) => t.artifactDigest === command.artifactDigest,
      bad,
    ),
  );
  const ticket = yield* command.submission
    ? obtain.pipe(previewFailure(existing === null ? "upload" : "lookup"))
    : obtain;
  const url = origin + "/p/" + ticket.key + "/";
  const verifySite = checkSite(protectedClient, url, ticket.artifactDigest);
  yield* command.submission
    ? verifySite.pipe(previewFailure("verify"))
    : verifySite;
  return { ...ticket, url, ...(command.submission ? { transfer } : {}) };
});
const exchange = Effect.fn("release.exchange")(function* (
  command: typeof Command.Type,
) {
  const { origin, client, protectedClient } = yield* gatewayConnection();
  if (command.action === "preview")
    return yield* exchangePreview(protectedClient, origin, command);
  const data = yield* sendCommand(protectedClient, origin, command);

  if (command.action === "record") {
    const saved = yield* Schema.decodeUnknownEffect(Ticket)(data);
    if (
      saved.key !== command.receipt.key ||
      saved.artifactDigest !== command.receipt.artifactDigest ||
      saved.expires !== command.receipt.expires
    )
      return yield* bad();
    return { ...saved, url: origin + "/p/" + saved.key + "/" };
  }
  const state = yield* Schema.decodeUnknownEffect(State)(data);
  const url = origin + "/";
  if (command.action !== "status") {
    if (!state.current || state.generation !== command.generation + 1)
      return yield* bad();
    if (
      command.action === "promote" &&
      state.currentEvidence !== command.evidence
    )
      return yield* bad();
    yield* checkSite(client, url, state.current);
  }
  return { ...state, url };
});
type RequestCommand =
  | Exclude<typeof Command.Type, { action: "record" }>
  | (typeof Bundle.Type & {
      readonly action: "watch";
      readonly report: typeof Report.Type;
      readonly artifactDigest: typeof Ticket.Type.artifactDigest;
    });
export const executeRelease = Effect.fn("release.execute")(function* (
  command: RequestCommand,
) {
  if (command.action !== "watch") return yield* exchange(command);
  const { report, html, css, artifactDigest } = command;
  const ticket = yield* exchange({
    action: "preview",
    submission: submissionDigest(report),
    html,
    css,
    artifactDigest,
  });
  if (!("key" in ticket)) return yield* bad();
  yield* exchange({
    action: "record",
    receipt: {
      ...report,
      key: ticket.key,
      artifactDigest,
      expires: ticket.expires,
    },
  }).pipe(
    Effect.retry({
      times: 2,
      while: (e) => Schema.is(PlanError)(e) && e.phase === "conflict",
      schedule: Schedule.spaced("100 millis"),
    }),
    previewFailure("record"),
  );
  return ticket;
});
type PreviewInputs = Omit<typeof Receipt.Type, "expires">;
const readGateway = Effect.fn("release.readGateway")(function* <
  S extends Schema.Constraint,
>(
  phase: "handover" | "listing",
  schema: S,
  path = phase === "listing" ? "/p/receipts" : "/p/handover",
) {
  const { origin, protectedClient } = yield* gatewayConnection();
  const reply = yield* protectedClient.get(origin + path).pipe(gatewayRead);
  if (reply.status === 401 || reply.status === 403) return yield* denied();
  if (reply.status !== 200) return yield* failed(phase);
  const data = yield* Schema.decodeEffect(schema)(yield* reply.json, {
    onExcessProperty: "error",
  });
  return { data, origin, client: protectedClient };
});
export const fetchPreviews = Effect.fn("release.previews")(function* () {
  const { data, origin } = yield* readGateway("listing", Recent);
  return previewList(data, new URL(origin));
});
export const verifyPreview = Effect.fn("release.verifyPreview")(function* (
  expected: PreviewInputs,
  registration?: Pick<typeof Registration.Type, "candidateHead" | "generation">,
) {
  const { data, origin, client } = yield* readGateway("listing", Recent);
  const { key, head } = expected;
  const matches = data.filter((r) => r.key === key && r.head === head);
  const row = matches[0];
  if (
    !row ||
    matches.length !== 1 ||
    row.expires <= (yield* Clock.currentTimeMillis)
  )
    return yield* failed("receipt");
  if (
    row.changeId !== expected.changeId ||
    row.version !== expected.version ||
    row.proposalDigest !== expected.proposalDigest ||
    row.root !== expected.root ||
    row.artifactDigest !== expected.artifactDigest
  )
    return yield* failed("mismatch");
  yield* checkSite(
    client,
    origin + "/p/" + row.key + "/",
    row.artifactDigest,
  ).pipe(previewFailure("verify"));
  if (row.expires <= (yield* Clock.currentTimeMillis))
    return yield* failed("receipt");
  if (!registration) return row;
  const result = yield* sendCommand(client, origin, {
    action: "register",
    receipt: row,
    ...registration,
  });
  const saved = yield* Schema.decodeUnknownEffect(Registered)(result, {
    onExcessProperty: "error",
  });
  return { ...row, ...saved, generation: registration.generation };
});
export const connected = <A, E>(
  effect: Effect.Effect<A, E, HttpClient.HttpClient>,
  phase: "handover" | "import" | "listing" | "release" | "watch",
) =>
  effect.pipe(
    Effect.provideService(Headers.CurrentRedactedNames, [
      "authorization",
      "cookie",
      "set-cookie",
      "x-api-key",
      "cf-access-client-id",
      "cf-access-client-secret",
    ]),
    Effect.provide(transport),
    Effect.timeout("30 seconds"),
    Effect.mapError((e) => (Schema.is(PlanError)(e) ? e : failed(phase))),
  );
export const release = (command: RequestCommand) =>
  connected(
    executeRelease(command),
    command.action === "watch" ? "watch" : "release",
  );
export const previews = connected(fetchPreviews(), "listing");
export const fetchHandover = connected(
  Effect.gen(function* () {
    const { data, origin } = yield* readGateway("handover", Handover);
    for (const { key, url } of data.previews)
      if (url !== `${origin}/p/${key}/`) return yield* failed("handover");
    return data;
  }),
  "handover",
);
export const fetchHistory = ({ before }: typeof HistoryQuery.Type) =>
  connected(
    readGateway(
      "handover",
      ReleaseHistory,
      "/p/history" + (before === undefined ? "" : "?before=" + String(before)),
    ).pipe(Effect.map(({ data }) => data)),
    "handover",
  );
export const verifySelf = Effect.fn("release.verifySelf")(
  function* (version: typeof Version.Type) {
    const { origin, protectedClient } = yield* gatewayConnection();
    const read = Effect.gen(function* () {
      const response = yield* HttpClient.withScope(protectedClient).get(
        origin + "/p/gateway-version",
      );
      return yield* readGatewayVersion(response.status, response.stream);
    }).pipe(Effect.scoped);
    return { origin, ...(yield* observeVersion(version, read)) };
  },
  (effect) =>
    connected(effect.pipe(Effect.timeout("25 seconds")), "release").pipe(
      Effect.mapError(() => failed("verify-self")),
    ),
);

export const importPreview = Effect.fn("release.importPreview")(
  function* (input: typeof ImportPreviewInput.Type) {
    const { origin, protectedClient } = yield* gatewayConnection();
    const request = yield* Req.bodyJson(
      Req.post(origin + "/p/mcp"),
      importRequest(input),
    );
    const response = yield* protectedClient.execute(request);
    if (response.status === 401 || response.status === 403)
      return yield* denied();
    if (response.status !== 200) return yield* failed("import");
    return yield* readImportPreview(
      yield* response.json,
      new URL(origin),
      input,
    );
  },
  (effect) => connected(effect, "import"),
);

export const checkPreview = (
  expected: PreviewInputs,
  registration?: Pick<typeof Registration.Type, "candidateHead" | "generation">,
) => connected(verifyPreview(expected, registration), "listing");

const privateEndpoint = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({ enabled: Schema.Literal(false) }),
});
const noDomains = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({ domains: Schema.Tuple([]) }),
});
const missing = Schema.Struct({
  success: Schema.Literal(false),
  errors: Schema.Tuple([Schema.Struct({ code: Schema.Literal(10007) })]),
});

const archiveError = () => failed("archive");
type Pair = Pick<
  Effect.Success<ReturnType<typeof loadPair>>,
  "manifest" | "cli" | "worker"
>;

export const archivePair = Effect.fn("self.archive")(
  function* (
    { manifest, cli, worker }: Pair,
    mode: "publish" | "verify" = "publish",
  ) {
    const config = yield* Config.all({
      account: Config.schema(account, "CLOUDFLARE_ACCOUNT_ID"),
      token: Config.Redacted("CLOUDFLARE_API_TOKEN"),
      bucket: Config.schema(Bucket, "LARANJA_BUILD_BUCKET"),
    });
    const base =
      "https://api.cloudflare.com/client/v4/accounts/" +
      config.account +
      "/r2/buckets/" +
      config.bucket;
    const client = HttpClient.mapRequest(
      yield* HttpClient.HttpClient,
      Req.bearerToken(config.token),
    );
    const settings = Effect.fn("archive.settings")(function* (suffix: string) {
      const response = yield* client.get(base + "/domains/" + suffix);
      if (response.status !== 200) return yield* archiveError();
      return yield* response.json;
    });
    if (
      !Schema.is(privateEndpoint)(yield* settings("managed")) ||
      !Schema.is(noDomains)(yield* settings("custom"))
    )
      return yield* archiveError();
    const save = Effect.fn("archive.save")(function* (
      key: string,
      bytes: Buffer,
    ) {
      const url = base + "/objects/" + key;
      let response = yield* client.get(url);
      if (
        mode === "publish" &&
        response.status === 404 &&
        Schema.is(missing)(yield* response.json)
      ) {
        const put = yield* client.execute(
          Req.put(url).pipe(
            Req.setHeader("If-None-Match", "*"),
            Req.bodyUint8Array(bytes, "application/octet-stream"),
          ),
        );
        if (put.status !== 200 || !Schema.is(Success)(yield* put.json))
          return yield* archiveError();
        response = yield* client.get(url);
      }
      if (response.status !== 200) return yield* archiveError();
      let offset = 0;
      yield* Stream.runForEach(response.stream, (chunk) => {
        const next = offset + chunk.byteLength;
        if (next > bytes.length || !bytes.subarray(offset, next).equals(chunk))
          return Effect.fail(archiveError());
        offset = next;
        return Effect.void;
      });
      if (offset !== bytes.length) return yield* archiveError();
      return key;
    });
    if (
      sha(worker) !== manifest.moduleDigest ||
      sha(cli) !== manifest.cliDigest
    )
      return yield* archiveError();
    const workerKey = yield* save(
      "self/sha256/" + manifest.moduleDigest,
      worker,
    );
    const cliKey = yield* save("self/sha256/" + manifest.cliDigest, cli);
    const line = yield* Schema.encodeEffect(
      Schema.fromJsonString(SelfManifest),
    )(manifest);
    const manifestKey = yield* save(
      "self/builds/" + manifest.fingerprint + ".json",
      Buffer.from(line),
    );
    return {
      ...manifest,
      bucket: config.bucket,
      workerKey,
      cliKey,
      manifestKey,
    };
  },
  (effect) =>
    effect.pipe(Effect.timeout("10 minutes"), Effect.mapError(archiveError)),
);

export const storeArchive = (pair: Pair) =>
  archivePair(pair).pipe(Effect.provide(transport));

export const Probe = Schema.Struct({
  id: Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]+\.access$/)),
  secret: Schema.RedactedFromValue(Schema.NonEmptyString),
});
const apiClient = Effect.fn("candidate.api")(function* (
  id: typeof account.Type,
) {
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  const client = yield* HttpClient.HttpClient;
  return (path: string) =>
    client.execute(
      Req.get(
        "https://api.cloudflare.com/client/v4/accounts/" + id + path,
      ).pipe(Req.bearerToken(token)),
    );
});
const candidateDigest = Effect.fn("candidate.digest")(function* (
  response: HttpClientResponse.HttpClientResponse,
) {
  const form = yield* response.formData;
  const modules: unknown[] = Array.from(form.values());
  const mod = modules[0];
  if (modules.length !== 1) return yield* failed("verify");
  if (typeof mod === "string") return sha(mod);
  if (!(mod instanceof Blob)) return yield* failed("verify");
  return sha(
    new Uint8Array(
      yield* Effect.tryPromise({
        try: () => mod.arrayBuffer(),
        catch: () => failed("verify"),
      }),
    ),
  );
});
const anonymousCheck = Effect.fn("candidate.anonymous")(function* (
  url: string,
) {
  const client = yield* HttpClient.HttpClient;
  const checkpoint = yield* CandidateCheckpoint;
  for (const [part, stage] of anonymousProbes) {
    yield* checkpoint(stage);
    const r = yield* client.get(url + part);
    if (r.status >= 200 && r.status < 300) return yield* failed("privacy");
    if (r.status !== 302 && r.status !== 403) return yield* failed("verify");
  }
});
export const checkCandidate = Effect.fn("candidate.check")(
  function* (
    id: typeof account.Type,
    name: string,
    url: string,
    digest: typeof BuildReceipt.Type.build.moduleDigest,
    probe: typeof Probe.Type,
  ) {
    const checkpoint = yield* CandidateCheckpoint;
    const api = yield* apiClient(id);
    const path = "/workers/scripts/" + name;
    const host = yield* api(path + "/subdomain");
    if (host.status !== 200) return yield* failed("verify");
    if (!Schema.is(CandidateSubdomainDisabled)(yield* host.json))
      return yield* failed("privacy");
    yield* checkpoint("provider-module");
    const raw = yield* api(path);
    if (raw.status !== 200) return yield* failed("verify");
    if ((yield* candidateDigest(raw)) !== digest)
      return yield* failed("verify");
    yield* anonymousCheck(url);
    const access = HttpClient.mapRequest(
      yield* HttpClient.HttpClient,
      Req.setHeaders({
        "CF-Access-Client-Id": probe.id,
        "CF-Access-Client-Secret": Redacted.value(probe.secret),
      }),
    );
    yield* checkpoint("authenticated-identity");
    const response = yield* access.get(url + "/p/identity");
    if (response.status !== 200) return yield* failed("verify");
    const identity = yield* response.json;
    if (
      !Schema.is(CandidateViewer)(identity) ||
      identity.principal !== "service:" + probe.id
    )
      return yield* failed("privacy");
    yield* checkpoint("authenticated-dashboard");
    const dashboard = yield* access.get(url + "/p/");
    if (
      dashboard.status !== 200 ||
      !(yield* dashboard.text).includes("<title>Change previews")
    )
      return yield* failed("verify");
    yield* checkpoint("authenticated-release-denial");
    const denial = yield* access.execute(
      Req.post(url + "/_release").pipe(
        Req.setHeader("X-Laranja-Command", "1"),
        Req.bodyText('{"action":"status"}', "application/json"),
      ),
    );
    if (denial.status >= 200 && denial.status < 300)
      return yield* failed("privacy");
    if (denial.status !== 403) return yield* failed("verify");
  },
  (effect) =>
    effect.pipe(
      Effect.provide(FetchHttpClient.layer),
      Effect.provideService(FetchHttpClient.RequestInit, {
        redirect: "manual",
        credentials: "omit",
        cache: "no-store",
      }),
      withCandidateCheck,
    ),
);
const Inventory = Schema.Struct({
  success: Schema.Literal(true),
  result_info: Schema.Struct({
    page: Schema.Int,
    count: Schema.Int,
    total_count: Schema.Int,
  }),
  result: Schema.Array(
    Schema.Struct({
      name: Schema.optionalKey(Schema.String),
      service: Schema.optionalKey(Schema.String),
    }),
  ),
});
// A provider can create a resource before its ID reaches Terraform state.
const orphanCheck = Effect.fn("candidate.inventory")(function* (
  id: typeof account.Type,
  name: string,
) {
  const api = yield* apiClient(id);
  for (const path of [
    "/workers/domains",
    "/access/apps",
    "/access/service_tokens",
  ]) {
    let seen = 0;
    for (let page = 1; ; page++) {
      const r = yield* api(path + "?per_page=50&page=" + String(page));
      if (r.status !== 200) return yield* failed("cleanup");
      const { result, result_info: info } = yield* Schema.decodeUnknownEffect(
        Inventory,
      )(yield* r.json);
      if (info.page !== page || info.count !== result.length)
        return yield* failed("cleanup");
      if (
        result.some((item) => {
          const key = path === "/workers/domains" ? item.service : item.name;
          return !key || key === name;
        })
      )
        return yield* failed("cleanup");
      seen += info.count;
      if (seen === info.total_count) break;
      if (!info.count || seen > info.total_count)
        return yield* failed("cleanup");
    }
  }
});
export const checkRemoved = Effect.fn("candidate.removed")(
  function* (
    id: typeof account.Type,
    name: string,
    ids: typeof Resources.Type | undefined,
  ) {
    const api = yield* apiClient(id);
    const targets: [string, number][] = [
      ["/workers/scripts/" + name + "/script-settings", 10007],
      ["/r2/buckets/" + name, 10006],
    ];
    if (ids)
      targets.push(
        ["/workers/domains/" + ids.domain, 100114],
        ["/access/apps/" + ids.application, 11021],
        ["/access/service_tokens/" + ids.token, 12135],
      );
    if (!ids) yield* orphanCheck(id, name);
    for (const [path, code] of targets) {
      const r = yield* api(path);
      if (
        r.status !== 404 ||
        !Schema.is(
          Schema.Struct({
            success: Schema.Literal(false),
            errors: Schema.Tuple([
              Schema.Struct({ code: Schema.Literal(code) }),
            ]),
          }),
        )(yield* r.json)
      )
        return yield* failed("cleanup");
    }
  },
  (effect) =>
    effect.pipe(
      Effect.provide(transport),
      Effect.timeout("35 seconds"),
      Effect.mapError(() => failed("cleanup")),
    ),
);

const updateFailure = () => failed("update");
export const updateCloud = Effect.fn("update.cloud")(function* () {
  const id = yield* Config.schema(account, "CLOUDFLARE_ACCOUNT_ID");
  const token = yield* Config.Redacted("CLOUDFLARE_API_TOKEN");
  const client = HttpClient.mapRequest(
    yield* HttpClient.HttpClient,
    Req.bearerToken(token),
  );
  const base =
    "https://api.cloudflare.com/client/v4/accounts/" + id + "/workers/";
  const query = Effect.fn("update.query")(function* (
    path: string,
    body?: unknown,
  ) {
    const url = base + path;
    const req =
      body === undefined
        ? Req.get(url)
        : Req.post(url).pipe(
            Req.bodyText(
              yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
                body,
              ),
              "application/json",
            ),
          );
    const response = yield* client.execute(req);
    if (response.status !== 200 && response.status !== 201)
      return yield* updateFailure();
    const data = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ success: Schema.Literal(true), result: Schema.Unknown }),
    )(yield* response.json);
    return data.result;
  });
  const preview = Effect.fn("update.preview")(function* (name: string) {
    const path = "scripts/" + name;
    const subdomain = yield* query(path + "/subdomain");
    if (!Schema.is(CandidateSubdomainDisabled.fields.result)(subdomain))
      return yield* updateFailure();
    const r = yield* client.get(base + path);
    if (r.status !== 200) return yield* updateFailure();
    return yield* candidateDigest(r);
  });
  return { id, query, preview };
});
export const updateTransport = transport;

export const gatewayControl = Effect.fn("gateway.control")(
  function* <S extends Schema.Decoder<unknown>>(
    path: string,
    schema: S,
    body?: string,
  ) {
    const { origin, protectedClient } = yield* gatewayConnection();
    const url = origin + path;
    const request =
      body === undefined
        ? Req.get(url)
        : Req.post(url).pipe(
            Req.setHeader("X-Laranja-Command", "1"),
            Req.bodyText(body, "application/json"),
          );
    const response = yield* protectedClient.execute(
      path.split("?")[0] === "/p/change"
        ? request.pipe(
            Req.setHeader(previewHeader, "1"),
            Req.setHeader(historyHeader, "1"),
          )
        : request,
    );
    if (response.status === 401 || response.status === 403)
      return yield* denied();
    if (response.status === 409) return yield* failed("conflict");
    if (response.status !== 200) return yield* bad();
    return yield* Schema.decodeEffect(schema)(yield* response.json, {
      onExcessProperty: "error",
    });
  },
  (effect) => connected(effect, "release"),
);
