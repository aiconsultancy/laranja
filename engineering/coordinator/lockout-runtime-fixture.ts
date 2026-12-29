import { expect } from "bun:test";
import { join } from "node:path";

import { Effect, Schema } from "effect";
import {
  Miniflare,
  CoreHeaders,
  fetch as miniflareFetch,
  convertV4MiniflareOptions,
  Response as MiniflareResponse,
} from "miniflare";

import { sha } from "../../src/hosts/build.ts";
import { gatewayVersionBinding } from "../../src/hosts/gateway-version.ts";
import {
  gatewayPair,
  type gatewayProvider,
} from "../../tests/gateway-lockout-fixture.ts";
import {
  lockoutTarget,
  readOwner,
  transport,
} from "../../tests/lockout-probe-fixture.ts";
import { issuer, policy, sign, signingKeys } from "../../tests/site-fixture.ts";

const compile = Effect.fnUntraced(function* (broken: boolean) {
  const built = yield* Effect.promise(() =>
    Bun.build({
      entrypoints: [join(import.meta.dir, "lockout-gateway-fixture.ts")],
      target: "browser",
      external: ["node:*"],
      format: "esm",
      minify: true,
      define: { BROKEN_IDENTITY: String(broken) },
    }),
  );
  const [output] = built.outputs;
  if (!built.success || !output || built.outputs.length !== 1)
    return yield* Effect.die("expected a single gateway module");
  return yield* Effect.promise(() => output.text());
});

export const executablePair = Effect.gen(function* () {
  const retained = yield* compile(false);
  const promoted = yield* compile(true);
  expect(retained).not.toBe(promoted);
  return gatewayPair(retained, promoted);
});

// Keep the socket and the body on the same cancellation signal. The
// loopback deadline uses real time even when the probe runs on a test clock.
export function readGatewayResponse(
  open: (signal: AbortSignal) => Promise<
    Pick<Response, "arrayBuffer" | "status"> & {
      readonly headers: Iterable<readonly [string, string]>;
    }
  >,
  current: () => boolean,
) {
  return Effect.promise((cancel) => {
    const signal = AbortSignal.any([cancel, AbortSignal.timeout(5000)]);
    return open(signal).then((response) =>
      response.arrayBuffer().then((bytes) => {
        signal.throwIfAborted();
        if (!current()) throw new Error("deployment changed during request");
        return new Response(bytes, {
          status: response.status,
          headers: Object.fromEntries(response.headers),
        });
      }),
    );
  });
}

// Only the locally built synthetic provider exports can reach Workerd.
// The deployment, not the probe, selects the module and its version binding.
export const activeGateway = Effect.fnUntraced(function* (
  provider: ReturnType<typeof gatewayProvider>,
  expected: ReturnType<typeof gatewayPair>["candidate"],
) {
  const bundle = provider.activeBundle();
  const entry = bundle?.modules[0];
  if (
    bundle?.modules.length !== 1 ||
    !entry ||
    bundle.main_module !== entry.name ||
    entry.content_type !== "application/javascript+module" ||
    bundle.id !== expected.version ||
    bundle.id !== provider.activeVersion()
  )
    return yield* Effect.die("unexpected active version");
  const bytes = Buffer.from(entry.content_base64, "base64");
  const script = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  expect(sha(bytes)).toBe(expected.digest);
  expect(sha(script)).toBe(expected.digest);
  const access = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(policy);
  const declares = (name: string, type: string) => {
    const entries = bundle.bindings.filter((item) => item.name === name);
    return entries.length === 1 && entries[0]?.type === type;
  };
  if (
    !declares("ACCESS_POLICY", "secret_text") ||
    !declares("STORE", "r2_bucket")
  )
    return yield* Effect.die("missing gateway bindings");
  // The identity and version requests use no coordinator binding. This
  // harness cannot verify enforcement of the hold through that binding.
  const runtime = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new Miniflare(
          convertV4MiniflareOptions({
            host: "127.0.0.1",
            cf: false,
            workers: [
              {
                modules: true,
                script,
                compatibilityDate: bundle.compatibility_date,
                compatibilityFlags: bundle.compatibility_flags,
                bindings: {
                  ACCESS_POLICY: access,
                  ...(declares(gatewayVersionBinding, "version_metadata")
                    ? { [gatewayVersionBinding]: { id: bundle.id } }
                    : {}),
                },
                r2Buckets: ["STORE"],
                outboundService: (request) =>
                  request.method === "GET" &&
                  request.url === issuer + "/cdn-cgi/access/certs"
                    ? MiniflareResponse.json(signingKeys)
                    : new MiniflareResponse(null, { status: 403 }),
              },
            ],
          }),
        ),
    ),
    (worker) => Effect.promise(() => worker.dispose()),
  );
  const request = Effect.fnUntraced(function* (
    url: string,
    assertion?: string,
  ) {
    if (
      provider.activeBundle() !== bundle ||
      new URL(url).origin !== lockoutTarget.origin
    )
      return yield* Effect.die("active deployment changed");
    const site = new URL(url);
    const listener = new URL(yield* Effect.promise(() => runtime.ready));
    listener.pathname = site.pathname;
    listener.search = site.search;
    if (listener.hostname !== "127.0.0.1")
      return yield* Effect.die("expected loopback");
    return yield* readGatewayResponse(
      (signal) =>
        miniflareFetch(listener, {
          signal,
          headers: {
            [CoreHeaders.ORIGINAL_URL]: url,
            ...(assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {}),
          },
          redirect: "manual",
        }),
      () => provider.activeBundle() === bundle,
    );
  });
  const run = Effect.runPromiseWith(yield* Effect.context<never>());
  const dispatch = (url: string, signal: AbortSignal, assertion?: string) =>
    run(request(url, assertion), { signal });
  const observe = Effect.gen(function* () {
    const token = yield* Effect.promise(() => sign("owner"));
    const response = yield* request(
      lockoutTarget.origin + "/p/identity",
      token,
    );
    return yield* readOwner(response);
  });
  return { observe, fetch: transport(dispatch), bundle };
});
