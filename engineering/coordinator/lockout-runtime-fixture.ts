import { expect } from "bun:test";
import { join } from "node:path";
import { isDeepStrictEqual } from "node:util";

import { Effect, Schema } from "effect";
import {
  CoreHeaders,
  fetch as miniflareFetch,
  Response as MiniflareResponse,
} from "miniflare";

import { Principal } from "../../src/hosts/access.ts";
import { sha } from "../../src/hosts/build.ts";
import type { EnvironmentInput } from "../../src/hosts/environment-contract.ts";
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
import {
  issuer,
  audience,
  policy,
  sign,
  signingKeys,
} from "../../tests/site-fixture.ts";
import type { identities } from "./identity-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";

export const gatewayProject = {
  organizationId: "studio",
  projectId: "welcome",
};
const production = [
  gatewayProject.organizationId,
  gatewayProject.projectId,
  "production",
].join("/");
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

// Identity and version probes and the production action all use this
// synthetic issuer. Both workers independently verify its signed tokens.
export const gatewayKeys = Effect.gen(function* () {
  const keys: Effect.Success<ReturnType<typeof identities>> = {
    issuer,
    audience,
    jwks: yield* json(signingKeys),
    token: Effect.fnUntraced(function* (principal, claims = {}) {
      const id = yield* Schema.decodeEffect(Principal)(principal);
      const service = id.startsWith("service:");
      return yield* Effect.promise(() =>
        sign(service ? "" : id.slice("user:".length), {
          ...(service ? { common_name: id.slice("service:".length) } : {}),
          ...claims,
        }),
      );
    }),
  };
  return keys;
});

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
  host: CoordinatorRuntime,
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
  const access = yield* json({ ...policy, changeScope: gatewayProject });
  const declares = (name: string, type: string) => {
    const entries = bundle.bindings.filter((item) => item.name === name);
    return entries.length === 1 && entries[0]?.type === type;
  };
  if (
    !declares("ACCESS_POLICY", "secret_text") ||
    !declares("STORE", "r2_bucket")
  )
    return yield* Effect.die("missing gateway bindings");
  const scope = bundle.bindings.find(
    (item) => item.name === "ENVIRONMENT_SCOPE",
  )?.text;
  const namespaces = bundle.bindings.filter(
    (item) => item.name === "ENVIRONMENTS",
  );
  if (
    !declares("ENVIRONMENT_SCOPE", "plain_text") ||
    scope !== production ||
    !isDeepStrictEqual(namespaces, [
      {
        name: "ENVIRONMENTS",
        type: "durable_object_namespace",
        class_name: "TrustedHost",
        script_name: "synthetic-coordinator",
      },
    ]) ||
    bundle.bindings.some((item) => item.name === "ENVIRONMENT_EPOCH")
  )
    return yield* Effect.die("unexpected synthetic coordinator binding");
  const { address, trace } = yield* host.restartWithGateway({
    name: "gateway",
    routes: [lockoutTarget.origin + "/*"],
    modules: true,
    script,
    compatibilityDate: bundle.compatibility_date,
    compatibilityFlags: bundle.compatibility_flags,
    bindings: {
      ACCESS_POLICY: access,
      ENVIRONMENT_SCOPE: scope,
      ...(declares(gatewayVersionBinding, "version_metadata")
        ? { [gatewayVersionBinding]: { id: bundle.id } }
        : {}),
    },
    r2Buckets: { STORE: "synthetic-gateway-store" },
    outboundService: (request) =>
      request.method === "GET" &&
      request.url === issuer + "/cdn-cgi/access/certs"
        ? MiniflareResponse.json(signingKeys)
        : new MiniflareResponse(null, { status: 403 }),
  });
  const request = Effect.fnUntraced(function* (
    url: string,
    assertion?: string,
    body?: string,
  ) {
    if (
      provider.activeBundle() !== bundle ||
      new URL(url).origin !== lockoutTarget.origin
    )
      return yield* Effect.die("active deployment changed");
    const site = new URL(url);
    const listener = new URL(address);
    listener.pathname = site.pathname;
    listener.search = site.search;
    if (listener.hostname !== "127.0.0.1")
      return yield* Effect.die("expected loopback");
    return yield* readGatewayResponse(
      (signal) =>
        miniflareFetch(listener, {
          signal,
          ...(body ? { method: "POST", body } : {}),
          headers: {
            [CoreHeaders.ORIGINAL_URL]: url,
            ...(body
              ? { "Content-Type": "application/json", "X-Laranja-Command": "1" }
              : {}),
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
  const environment = Effect.fnUntraced(function* (
    action?: typeof EnvironmentInput.Type,
    fault?: "wrong audience",
  ) {
    const jwt = yield* Effect.promise(() =>
      sign("owner", fault ? { aud: "incorrect-synthetic-audience" } : {}),
    );
    return yield* request(
      lockoutTarget.origin + "/p/project",
      jwt,
      yield* json(
        action
          ? { name: "act_environment", arguments: action }
          : { name: "get_environment" },
      ),
    );
  });
  return { observe, fetch: transport(dispatch), bundle, environment, trace };
});
