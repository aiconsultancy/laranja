import { Context, Effect, Layer, Redacted, Schema, Stream } from "effect";
import { FetchHttpClient, HttpClient, HttpClientRequest } from "effect/http";

const Reason = Schema.Literals([
  "configuration",
  "identity",
  "refused",
  "rate-limit",
  "unavailable",
  "invalid-response",
  "expired",
  "ancestry",
  "unconfirmed-mint",
  "revocation",
]);

export class GithubAppError extends Schema.TaggedError<GithubAppError>()(
  "GithubAppError",
  {
    reason: Reason,
    message: Schema.String,
    status: Schema.optionalKey(Schema.Number),
  },
) {}

export const githubAppFailure = (
  reason: GithubAppError["reason"],
  message: string,
  status?: number,
) =>
  GithubAppError.make({
    reason,
    message,
    ...(status === undefined ? {} : { status }),
  });

export interface GithubAppRequest {
  readonly method: "GET" | "POST" | "DELETE";
  readonly path: string;
  readonly credential: Redacted.Redacted<string>;
  readonly body?: object;
}

export interface GithubAppResponse {
  readonly status: number;
  readonly body?: unknown;
  readonly rateLimited?: boolean;
}

const origin = "https://api.github.com";
const invalidBody = () =>
  githubAppFailure("invalid-response", "GitHub returned an invalid response.");
const unavailable = () =>
  githubAppFailure("unavailable", "The GitHub App API is unavailable.");
const parseBody = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

export class GithubAppHttp extends Context.Service<
  GithubAppHttp,
  {
    readonly send: (
      request: GithubAppRequest,
    ) => Effect.Effect<GithubAppResponse, GithubAppError>;
  }
>()("laranja/hosts/GithubAppHttp") {
  static readonly layer = Layer.effect(
    GithubAppHttp,
    Effect.gen(function* () {
      const client = HttpClient.withScope(yield* HttpClient.HttpClient);
      return GithubAppHttp.of({
        send: (request) =>
          Effect.gen(function* () {
            if (!request.path.startsWith("/") || request.path.startsWith("//"))
              return yield* githubAppFailure(
                "configuration",
                "The GitHub App request path is invalid.",
              );
            const httpRequest = HttpClientRequest.make(request.method)(
              origin + request.path,
              {
                headers: {
                  Accept: "application/vnd.github+json",
                  Authorization: `Bearer ${Redacted.value(request.credential)}`,
                  "User-Agent": "Laranja",
                  "X-GitHub-Api-Version": "2026-03-10",
                },
              },
            );
            const response = yield* client
              .execute(
                request.body === undefined
                  ? httpRequest
                  : yield* HttpClientRequest.bodyJson(
                      httpRequest,
                      request.body,
                    ),
              )
              .pipe(Effect.mapError(unavailable));
            const { status, headers } = response;
            if (status !== 200 && status !== 201)
              return {
                status,
                rateLimited:
                  status === 429 ||
                  (status === 403 &&
                    (headers["x-ratelimit-remaining"] === "0" ||
                      headers["retry-after"] !== undefined)),
              };

            // Compare can include patches even when requesting one commit.
            const maxBytes = request.path.includes("/compare/")
              ? 8 * 1024 * 1024
              : 512 * 1024;
            const bytes = new Uint8Array(maxBytes);
            const size = yield* Stream.runFoldEffect(
              response.stream,
              () => 0,
              (size, chunk) => {
                const total = size + chunk.byteLength;
                if (total > bytes.byteLength) return Effect.fail(invalidBody());
                return Effect.sync(() => {
                  bytes.set(chunk, size);
                  return total;
                });
              },
            );
            const bodyText = yield* Effect.try({
              try: () =>
                new TextDecoder("utf-8", { fatal: true }).decode(
                  bytes.subarray(0, size),
                ),
              catch: invalidBody,
            });
            const body = yield* parseBody(bodyText).pipe(
              Effect.mapError(invalidBody),
            );
            return { status, body };
          }).pipe(
            Effect.scoped,
            Effect.provideService(FetchHttpClient.RequestInit, {
              redirect: "manual",
              credentials: "omit",
              cache: "no-store",
            }),
            Effect.provideService(HttpClient.TracerDisabledWhen, () => true),
            Effect.mapError((error) =>
              error._tag === "GithubAppError" ? error : unavailable(),
            ),
          ),
      });
    }),
  ).pipe(Layer.provide(FetchHttpClient.layer));
}
