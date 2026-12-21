import { randomBytes } from "node:crypto";

import {
  Config,
  Console,
  Context,
  Effect,
  Layer,
  Fiber,
  Schedule,
  Schema,
} from "effect";
import {
  HttpClient,
  HttpClientRequest as Req,
  FetchHttpClient,
} from "effect/http";

import {
  Hosted,
  WorkerName,
  PlanError,
  BuildReceipt,
  CloudReceipt,
} from "../preview-plan/index.ts";
import { sha, type Asset } from "./build.ts";

type Target = typeof Hosted.Type;
const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
const account = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("CloudflareAccountId"),
);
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
    enable: requireSuccess(
      path + "/subdomain",
      "POST",
      '{"enabled":true,"previews_enabled":false}',
    ),
    verify: (files: readonly Asset[]) => verify(client, target.url, files),
    remove: Effect.gen(function* () {
      const current = yield* settings;
      if (current.status === 404 && Schema.is(Missing)(current.data)) return;
      if (
        !current.ok ||
        !Schema.is(Ownership)(current.data) ||
        !current.data.result.tags.includes(tag)
      )
        return yield* failed("cleanup");
      yield* requireSuccess(path, "DELETE");
    }).pipe(Effect.mapError(() => failed("cleanup"))),
  } satisfies Session;
});
export const provider = Layer.effect(
  Provider,
  Effect.gen(function* () {
    const client = yield* HttpClient.HttpClient;
    return Provider.of({ connect: connect(client) });
  }),
);
export const cloud = provider.pipe(
  Layer.provide(
    FetchHttpClient.layer.pipe(
      Layer.provide(
        Layer.succeed(FetchHttpClient.RequestInit, {
          redirect: "error",
          credentials: "omit",
          cache: "no-store",
        }),
      ),
    ),
  ),
);

export const publish = Effect.fn("cloud.publish")(function* (
  receipt: typeof BuildReceipt.Type,
  bytes: Buffer,
  files: readonly Asset[],
  json: boolean,
  stop: Effect.Effect<void>,
) {
  if (sha(bytes) !== receipt.build.moduleDigest) return yield* failed("store");
  const session = yield* (yield* Provider).connect;
  const stopped = yield* Effect.forkScoped(stop, { startImmediately: true });
  yield* Console.error("Temporary public Worker · " + session.target.worker);
  const serve = Effect.gen(function* () {
    yield* session.enable;
    yield* session.verify(files);
    const line = yield* Schema.encodeEffect(
      Schema.fromJsonString(CloudReceipt),
    )({
      ...receipt,
      ...session.target,
      nextAction: "review-outcome",
    }).pipe(Effect.mapError(() => failed("output")));
    yield* Console.log(
      json
        ? line
        : [
            receipt.proposal.changeId + " · " + session.target.url,
            "Revision " + receipt.head,
            "Worker SHA-256 " + receipt.build.moduleDigest,
            "Ctrl+C removes this public preview.",
          ].join("\n"),
    );
    return yield* Effect.never;
  });
  // Wait for the upload to settle before looking up ownership, even on interruption.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const active = stopped.pipe(Fiber.join, Effect.raceFirst(serve), restore);
      const result = yield* Effect.exit(
        session.upload(bytes).pipe(Effect.andThen(active)),
      );
      yield* session.remove;
      return yield* result;
    }),
  );
});
