import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, Option, Schema, ScopedRef, Semaphore } from "effect";
import {
  CoreHeaders,
  Miniflare,
  convertV4MiniflareOptions,
  Response as MiniflareResponse,
  fetch as miniflareFetch,
  type V4WorkerOptions,
} from "miniflare";

import type { Scope } from "./environment.ts";
import { fixtureIssuer } from "./identity-fixture.ts";

export class CoordinatorRuntimeError extends Schema.TaggedError<CoordinatorRuntimeError>()(
  "CoordinatorRuntimeError",
  {
    phase: Schema.Literals([
      "directory",
      "bundle",
      "boot",
      "request",
      "dispose",
    ]),
    cause: Schema.Defect(),
  },
) {}

interface OperatorRelay {
  readonly channel: "admin" | "approval" | "import-status" | "receipt";
  readonly origin: string;
  readonly orderDigest: string;
}

export interface CoordinatorRuntime {
  readonly control: Effect.Effect<
    Awaited<ReturnType<Miniflare["getR2Bucket"]>>,
    CoordinatorRuntimeError
  >;
  readonly origin: Effect.Effect<
    Awaited<ReturnType<Miniflare["getR2Bucket"]>>,
    CoordinatorRuntimeError
  >;
  readonly provider: Effect.Effect<
    Awaited<ReturnType<Miniflare["getDurableObjectNamespace"]>>,
    CoordinatorRuntimeError
  >;
  readonly database: Effect.Effect<
    Awaited<ReturnType<Miniflare["getD1Database"]>>,
    CoordinatorRuntimeError
  >;
  readonly bucket: Effect.Effect<
    Awaited<ReturnType<Miniflare["getR2Bucket"]>>,
    CoordinatorRuntimeError
  >;
  readonly request: (
    scope: typeof Scope.Type,
    request: Request,
  ) => Effect.Effect<Response, CoordinatorRuntimeError>;
  readonly restart: Effect.Effect<void, CoordinatorRuntimeError>;
  readonly restartWithGateway: (
    worker: V4WorkerOptions,
  ) => Effect.Effect<
    { address: URL; trace: () => unknown[] },
    CoordinatorRuntimeError
  >;
  readonly restartWithRelay: (
    relay: OperatorRelay,
  ) => Effect.Effect<void, CoordinatorRuntimeError>;
  readonly operatorRequest: (
    url: string,
    headers: Record<string, string>,
  ) => Effect.Effect<MiniflareResponse, CoordinatorRuntimeError>;
}

function attempt<A>(
  phase: CoordinatorRuntimeError["phase"],
  run: (signal: AbortSignal) => Promise<A>,
) {
  return Effect.tryPromise({
    try: run,
    catch: (cause) => CoordinatorRuntimeError.make({ phase, cause }),
  });
}

const bundle = Effect.fnUntraced(function* (entry: string) {
  const result = yield* attempt("bundle", () =>
    Bun.build({
      entrypoints: [fileURLToPath(new URL(entry, import.meta.url))],
      target: "browser",
      external: ["cloudflare:*", "node:*"],
      format: "esm",
    }),
  );
  const output = result.outputs[0];
  if (!result.success || !output)
    return yield* CoordinatorRuntimeError.make({
      phase: "bundle",
      cause: result.logs,
    });
  return yield* attempt("bundle", () => output.text());
});

export const holdFaults = [
  "untimed-hold",
  "missing-live-hold",
  "invalid-hold",
  "future-hold",
  "stray-hold",
  "readback-hold",
] as const;
export const admissionFaults = [
  "early incident",
  "later application",
  "later null",
  "inconsistent live",
  "inconsistent evidence",
  "inconsistent executing",
  "inconsistent failed",
  "missing journal",
  "untimed observation",
  "contradictory time",
  "early cancellation",
  "orphan successor",
  "orphan reconciliation",
  "orphan rollback",
  "orphan refresh",
  "still future",
  "orphan before approval",
  "noninitial writer",
  "orphan import",
  "stray reconciliation",
] as const;
export type HoldFault =
  | (typeof holdFaults)[number]
  | (typeof admissionFaults)[number];

type Profile =
  | "direct"
  | "hold"
  | HoldFault
  | "late-hold"
  | "rewind-hold"
  | "approval"
  | "lose-provider-reply"
  | "serving"
  | "origin";

export const holdFault = (profile?: string) =>
  [...holdFaults, ...admissionFaults].find((fault) => profile === fault);

function hostEntry(trusted: boolean, profile?: Profile) {
  if (profile === "direct") return "./direct-admission-fixture.ts";
  if (profile === "hold") return "./hold-fixture.ts";
  if (profile === "late-hold") return "./late-hold-fixture.ts";
  if (profile === "rewind-hold") return "./rewind-hold-fixture.ts";
  if (holdFault(profile)) return "./hold-fault-fixture.ts";
  if (profile === "approval") return "./approval-fixture.ts";
  const host =
    profile === "origin"
      ? "./trusted.ts"
      : trusted
        ? "./trusted-fixture.ts"
        : "./unsigned-fixture.ts";
  return profile === "serving"
    ? "./serving-fixture.ts"
    : profile === "lose-provider-reply"
      ? "./lost-reply-fixture.ts"
      : host;
}

const binding = "ENVIRONMENT";
const coordinator = "coordinator";
const compatibilityDate = "2026-01-01";

// The offline public listener has no handover or status surface of its own.
const unmatched: V4WorkerOptions = {
  name: "unmatched",
  modules: true,
  compatibilityDate,
  script: "export default { fetch: () => new Response(null, { status: 404 }) }",
};

const boot = Effect.fn("coordinatorRuntime.boot")(function* (
  script: string,
  directory: string,
  jwks: string | undefined,
  handoverScope: typeof Scope.Type | undefined,
  profile: Profile | undefined,
  issuer: string,
  relay?: V4WorkerOptions,
) {
  // One observer for all objects in the namespace, private to this boot.
  const calls: unknown[] = [];
  const origin = profile === "origin" || profile === "direct";
  const fault = holdFault(profile);
  const host: V4WorkerOptions = {
    name: coordinator,
    modules: true,
    script,
    compatibilityDate,
    compatibilityFlags: ["nodejs_compat"],
    r2Buckets: origin ? ["STORE", "CONTROL", "PROVIDER"] : ["STORE", "CONTROL"],
    bindings: {
      ...(handoverScope ? { HANDOVER: handoverScope } : {}),
      ...(fault ? { HOLD_FAULT: fault } : {}),
    },
    serviceBindings:
      relay?.name === "gateway"
        ? {
            TRACE: (request) =>
              request.json().then((entry) => {
                calls.push(entry);
                return new MiniflareResponse(null);
              }),
          }
        : {},
    outboundService: (request) =>
      jwks !== undefined &&
      request.method === "GET" &&
      request.url === issuer + "/cdn-cgi/access/certs"
        ? new MiniflareResponse(jwks)
        : new MiniflareResponse(null, { status: 403 }),
    d1Databases: ["INDEX"],
    durableObjects: {
      ...(origin
        ? {}
        : { PROVIDER: { className: "TrialProvider", useSQLite: true } }),
      [binding]: {
        className: jwks === undefined ? "EnvironmentHost" : "TrustedHost",
        useSQLite: true,
      },
    },
  };
  const runtime = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new Miniflare({
          ...convertV4MiniflareOptions({
            host: "127.0.0.1",
            cf: false,
            workers: [unmatched, host, ...(relay ? [relay] : [])],
          }),
          resourcePersistencePath: directory,
        }),
      catch: (cause) => CoordinatorRuntimeError.make({ phase: "boot", cause }),
    }),
    (runtime) => attempt("dispose", () => runtime.dispose()).pipe(Effect.orDie),
  );
  const namespace = yield* attempt("boot", () =>
    runtime.getDurableObjectNamespace(binding, coordinator),
  );
  return { runtime, namespace, trace: () => calls.splice(0) };
});

export function withRuntime<A, E, R>(
  use: (runtime: CoordinatorRuntime) => Effect.Effect<A, E, R>,
  jwks?: string,
  handoverScope?: typeof Scope.Type,
  profile?: Profile,
  issuer = fixtureIssuer,
): Effect.Effect<A, E | CoordinatorRuntimeError, R> {
  return Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      attempt("directory", () => mkdtemp(join(tmpdir(), "laranja-workerd-"))),
      (directory) =>
        attempt("dispose", () =>
          rm(directory, { force: true, recursive: true }),
        ).pipe(Effect.orDie),
    );
    const script = yield* bundle(hostEntry(jwks !== undefined, profile));
    const open = (relay?: V4WorkerOptions) =>
      boot(script, directory, jwks, handoverScope, profile, issuer, relay).pipe(
        Effect.asSome,
      );
    const active = yield* ScopedRef.fromAcquire(open());
    const restartLock = yield* Semaphore.make(1);
    const restart = (relay?: V4WorkerOptions) =>
      restartLock.withPermit(
        Effect.gen(function* () {
          // Release the first boot's SQLite handles before reopening its files.
          yield* ScopedRef.set(active, Effect.succeedNone);
          yield* ScopedRef.set(active, open(relay));
        }).pipe(Effect.uninterruptible),
      );
    const restartWithRelay = Effect.fnUntraced(function* (
      relay: OperatorRelay,
    ) {
      if (handoverScope === undefined || jwks === undefined)
        return yield* CoordinatorRuntimeError.make({
          phase: "boot",
          cause: "An operator relay requires a signed handover scope",
        });
      const relayScript = yield* bundle(`./${relay.channel}-channel.ts`);
      yield* restart({
        name: relay.channel,
        modules: true,
        script: relayScript,
        compatibilityDate,
        routes: [relay.origin + "/p/coordinator-" + relay.channel],
        bindings: {
          SITE_ORIGIN: relay.origin,
          ENVIRONMENT_SCOPE: handoverScope,
          ORDER_DIGEST: relay.orderDigest,
        },
        durableObjects: {
          ENVIRONMENTS: { className: "TrustedHost", scriptName: coordinator },
        },
        outboundService: () => new MiniflareResponse(null, { status: 403 }),
      });
    });
    const resources = Effect.gen(function* () {
      const current = yield* ScopedRef.get(active);
      if (Option.isNone(current))
        return yield* CoordinatorRuntimeError.make({
          phase: "request",
          cause: "Workerd is restarting",
        });
      return current.value;
    });
    const request = Effect.fn("coordinatorRuntime.request")(function* (
      scope: typeof Scope.Type,
      request: Request,
    ) {
      const { namespace } = yield* resources;
      const body = request.body
        ? yield* attempt("request", () => request.arrayBuffer())
        : null;
      const response = yield* attempt("request", (signal) =>
        namespace.get(namespace.idFromName(scope)).fetch(request.url, {
          method: request.method,
          headers: Array.from(request.headers.entries()),
          body,
          signal,
        }),
      );
      const responseBody = response.body
        ? yield* attempt("request", () => response.arrayBuffer())
        : null;
      return new Response(responseBody, {
        status: response.status,
        statusText: response.statusText,
        headers: Array.from(response.headers.entries()),
      });
    });
    return yield* use({
      request,
      restart: restart(),
      restartWithGateway: Effect.fnUntraced(function* (worker) {
        if ((profile !== "hold" && !holdFault(profile)) || jwks === undefined)
          return yield* CoordinatorRuntimeError.make({
            phase: "boot",
            cause: "The gateway needs the signed hold profile",
          });
        yield* restart({
          ...worker,
          name: "gateway",
          durableObjects: {
            ENVIRONMENTS: { className: "TrustedHost", scriptName: coordinator },
          },
        });
        const { runtime, trace } = yield* resources;
        return { address: yield* attempt("boot", () => runtime.ready), trace };
      }),
      restartWithRelay,
      operatorRequest: Effect.fnUntraced(function* (url, headers) {
        const { runtime } = yield* resources;
        const listener = new URL(
          yield* attempt("request", () => runtime.ready),
        );
        const site = new URL(url);
        listener.pathname = site.pathname;
        listener.search = site.search;
        // Connect only to loopback while preserving the operator's exact URL.
        return yield* attempt("request", (signal) =>
          miniflareFetch(listener, {
            method: "POST",
            headers: { ...headers, [CoreHeaders.ORIGINAL_URL]: url },
            redirect: "manual",
            signal,
          }),
        );
      }),
      origin: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () =>
            runtime.getR2Bucket("PROVIDER", coordinator),
          ),
        ),
      ),
      provider: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () =>
            runtime.getDurableObjectNamespace("PROVIDER", coordinator),
          ),
        ),
      ),
      database: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getD1Database("INDEX", coordinator)),
        ),
      ),
      control: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getR2Bucket("CONTROL", coordinator)),
        ),
      ),
      bucket: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getR2Bucket("STORE", coordinator)),
        ),
      ),
    });
  }).pipe(Effect.scoped);
}
