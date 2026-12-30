import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import {
  Context,
  Effect,
  type Fiber,
  Option,
  Scheduler,
  Schema,
  ScopedRef,
  Semaphore,
} from "effect";
import {
  CoreHeaders,
  Miniflare,
  convertV4MiniflareOptions,
  Response as MiniflareResponse,
  fetch as miniflareFetch,
  type V4WorkerOptions,
} from "miniflare";

import {
  recoveryDisconnect,
  heldBody,
  heldBytes,
} from "../../src/hosts/environment-binding.ts";
import {
  operatorGuard,
  readerCancellation,
  type RecoveryWindow,
} from "../../src/hosts/environment-clock.ts";
import {
  releaseRecoveryInput,
  requestBody,
} from "../../src/hosts/gateway-input.ts";
import { error } from "../../src/hosts/preview-receipt.ts";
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

type Admission = Pick<RecoveryWindow, "close" | "active" | "observeAbort"> & {
  // Check binding identity only. The window samples grant freshness itself
  // and refuses nested delivery while this callback is running.
  readonly current: () => boolean;
};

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
  // The signed adapter owns interruption masking and late reply cleanup.
  // The host must signal disconnect, supply bounded transports and keep
  // its interruption guard through handoff. Recheck live authority
  // synchronously when delivering a private reply.
  readonly request: (
    scope: typeof Scope.Type,
    request: Request,
    window?: Admission,
  ) => Effect.Effect<Response, CoordinatorRuntimeError>;
  readonly restart: Effect.Effect<void, CoordinatorRuntimeError>;
  readonly restartWithOrigin: Effect.Effect<void, CoordinatorRuntimeError>;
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

type Dispatch = (
  scope: typeof Scope.Type,
  url: string,
  init: {
    method: string;
    headers: [string, string][];
    body: ArrayBuffer | null;
    signal: AbortSignal;
    redirect?: "manual";
  },
) => Promise<MiniflareResponse>;

const standalone = { close: () => {}, active: () => true };
const deniedInput = () =>
  CoordinatorRuntimeError.make({
    phase: "request",
    cause: "Recovery input unavailable",
  });

const deniedTransport = () =>
  CoordinatorRuntimeError.make({
    phase: "request",
    cause: "Recovery transport unavailable",
  });

// The query carries the target from a staged order of at most 64 KiB.
// Retain even a Promise-backed lookup through cancellation. The watcher
// can close the window and cancel unread input independently of that join.
const recoveryInput = Effect.fnUntraced(function* (
  transport: Effect.Effect<Dispatch, CoordinatorRuntimeError>,
  request: Request,
  window: Pick<RecoveryWindow, "close" | "active">,
  signal: AbortSignal,
) {
  const { method } = request;
  const body = requestBody(request, window.close);
  if (method !== "POST" || !body || signal.aborted || !window.active())
    return yield* deniedInput();
  const headers = Array.from(request.headers.entries());
  const prepare = Effect.gen(function* () {
    const dispatch = yield* transport.pipe(
      Effect.uninterruptible,
      Effect.mapError(deniedTransport),
      Effect.catchDefect(() => Effect.fail(deniedTransport())),
    );
    // A sibling can revoke the binding without aborting this request.
    if (body.locked || request.bodyUsed || !window.active() || signal.aborted)
      return yield* deniedInput();
    const bytes = yield* heldBytes(body, 65536, window.close).pipe(
      Effect.mapError(deniedInput),
    );
    return { dispatch, body: bytes.slice().buffer, method, headers };
  });
  return yield* Effect.raceFirst(
    recoveryDisconnect(signal, window.close).pipe(Effect.mapError(deniedInput)),
    prepare.pipe(
      operatorGuard(window.close, Effect.never, releaseRecoveryInput(request)),
    ),
  ).pipe(Effect.interruptible);
});

// A prior listener can stop propagation on the caller signal. Observe a
// private dependent signal across the entire signed request, including the
// intervals when a reader or the transport changes its own subscriptions.
function watchStatus(
  request: Request,
  reader: Fiber.Fiber<unknown, unknown>,
  window?: Admission,
) {
  const source = request.signal;
  const local = new AbortController();
  const signal = AbortSignal.any([source, local.signal]);
  const close = () => window?.close();
  const finish = window?.observeAbort(readerCancellation(source, reader));
  signal.addEventListener("abort", close, { once: true });
  if (source.aborted || signal.aborted) close();
  const active = () => !source.aborted && !signal.aborted;
  return {
    signal,
    active,
    revoke: () => {
      close();
      local.abort();
    },
    detach: () => signal.removeEventListener("abort", close),
    finish: (success: boolean) =>
      finish && window
        ? finish(() => success && window.current() && active())
        : success && active(),
  };
}

const statusPath = (url: string) =>
  new URL(url).pathname === "/_recovery-status";

const statusRequest = Effect.fnUntraced(function* (
  transport: Effect.Effect<Dispatch, CoordinatorRuntimeError>,
  scope: typeof Scope.Type,
  request: Request,
  target: { readonly window: Admission } | { readonly url: string },
) {
  const window = "window" in target ? target.window : undefined;
  const guard = window
    ? {
        close: window.close,
        active: () => window.current() && window.active(),
      }
    : standalone;
  let dispatched = false;
  const refusal = () => (dispatched ? deniedTransport() : deniedInput());
  const abandon = () => {
    guard.close();
    return releaseRecoveryInput(request);
  };
  const send = Effect.fnUntraced(function* ({
    signal,
    active,
  }: ReturnType<typeof watchStatus>) {
    const url = "url" in target ? target.url : request.url;
    if ("window" in target && !statusPath(url)) return yield* deniedInput();
    const { dispatch, body, method, headers } = yield* recoveryInput(
      transport,
      request,
      guard,
      signal,
    );
    const response = yield* attempt("request", (interrupted) => {
      const abort = AbortSignal.any([signal, interrupted]);
      if (!guard.active() || !active() || abort.aborted) {
        guard.close();
        throw deniedInput();
      }
      dispatched = true;
      return dispatch(scope, url, {
        method,
        headers,
        body,
        signal: abort,
        redirect: "manual",
      });
    }).pipe(Effect.mapError(refusal));
    return yield* recoveryResponse(response, guard, signal);
  });
  return yield* Effect.acquireUseRelease(
    Effect.withFiber((reader) =>
      Effect.try({
        try: () => watchStatus(request, reader, window),
        catch: deniedInput,
      }),
    ).pipe(Effect.onError(abandon)),
    // Signal the transport on fiber interruption, but retain late headers
    // under the mask until recoveryResponse owns the reply and its cleanup.
    (watch) =>
      send(watch).pipe(
        Effect.uninterruptible,
        operatorGuard(watch.revoke),
        Effect.interruptible,
        Effect.map((response) => ({ response, finish: watch.finish })),
      ),
    // Release the transport listener here. A successful read retains its
    // window observation through the outermost synchronous handoff.
    (watch, exit) =>
      (exit._tag === "Failure" ? abandon() : Effect.void).pipe(
        Effect.ensuring(
          Effect.sync(() => {
            watch.detach();
            if (exit._tag === "Failure") watch.finish(false);
          }),
        ),
      ),
  ).pipe(Effect.catchDefect(() => Effect.fail(refusal())));
});

// Keep the signed return outside the traced request and its resource
// bracket. A scoped service would restore the scheduler in a separate
// finalizer, allowing another yield before the synchronous caller sees
// the reply. Restore this fiber's context on both exits. Never add waits
// or transport to this handoff. On Effect upgrades rerun the signed
// scheduler probes in hold-recovery-input.test.ts. They check that the
// terminal sync resumes the caller before the scheduler can yield.
function handoff(
  response: Response,
  finish: (success: boolean) => boolean,
  window?: Admission,
) {
  return Effect.withFiber((fiber) => {
    const saved = fiber.context;
    return Effect.suspend(() => {
      fiber.setContext(
        Context.add(saved, Scheduler.PreventSchedulerYield, true),
      );
      return Effect.interruptible(
        Effect.sync(() => {
          const success = response.status === 200;
          const admitted = finish(success);
          return !success || admitted ? response : error(503);
        }),
      );
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          fiber.setContext(saved);
          window?.close();
        }),
      ),
      Effect.flatMap((reply) =>
        Effect.sync(() => {
          fiber.setContext(saved);
          return reply;
        }),
      ),
    );
  }).pipe(Effect.catchDefect(() => Effect.fail(deniedTransport())));
}

export const coordinatorRequest = (
  transport: Effect.Effect<Dispatch, CoordinatorRuntimeError>,
): CoordinatorRuntime["request"] => {
  const prepare = Effect.fn("coordinatorRuntime.request")(function* (
    scope: typeof Scope.Type,
    request: Request,
    window?: Admission,
  ) {
    // A supplied window must observe abort even during URL classification.
    if (window)
      return yield* statusRequest(transport, scope, request, { window });
    const { url, status } = yield* Effect.try({
      try: () => {
        const url = request.url;
        return { url, status: statusPath(url) };
      },
      catch: deniedInput,
    }).pipe(Effect.onError(() => releaseRecoveryInput(request)));
    if (status) return yield* statusRequest(transport, scope, request, { url });
    const dispatch = yield* transport;
    const body = request.body
      ? yield* attempt("request", () => request.arrayBuffer())
      : null;
    const response = yield* attempt("request", (signal) =>
      dispatch(scope, url, {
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
  return (scope, request, window) =>
    Effect.uninterruptibleMask((restore) =>
      restore(prepare(scope, request, window)).pipe(
        Effect.onError(() => Effect.sync(() => window?.close())),
        Effect.flatMap((prepared) =>
          prepared instanceof Response
            ? Effect.succeed(prepared)
            : handoff(prepared.response, prepared.finish, window),
        ),
      ),
    );
};

// Inspect the original Workerd metadata and stream before constructing a
// Bun Response. Standalone control probes have no queued client deliveries.
export const recoveryResponse = Effect.fnUntraced(function* (
  reply: MiniflareResponse,
  window: Pick<RecoveryWindow, "close" | "active"> = standalone,
  signal?: AbortSignal,
) {
  const { body, headers, redirected, status } = reply;
  // An interrupted fetch can fulfill under the mask before the stream
  // reader starts. Keep ownership of any untouched body through cancellation.
  const discard = Effect.gen(function* () {
    window.close();
    if (body && !body.locked && !reply.bodyUsed)
      yield* attempt("request", () => body.cancel()).pipe(Effect.ignore);
  }).pipe(Effect.uninterruptible);
  if (body && !(body instanceof ReadableStream)) {
    yield* discard;
    return error(503);
  }
  const read = heldBody(
    {
      body,
      // Preserve the live disturbance check through the operator guard.
      get bodyUsed() {
        return reply.bodyUsed;
      },
      headers,
      redirected,
      status,
    },
    window,
    signal,
  );
  const current = () => window.active() && !signal?.aborted;
  return yield* Effect.suspend(() =>
    current() ? read : Effect.fail(error(503)),
  ).pipe(
    operatorGuard(window.close),
    Effect.interruptible,
    Effect.onError(() => discard),
    Effect.match({
      onFailure: (response) => response,
      onSuccess: (body) => {
        const response = new Response(body, {
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        });
        if (current()) return response;
        window.close();
        return error(503);
      },
    }),
  );
});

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
    const open = (relay?: V4WorkerOptions, originScript?: string) =>
      boot(
        originScript ?? script,
        directory,
        jwks,
        handoverScope,
        originScript ? "origin" : profile,
        issuer,
        relay,
      ).pipe(Effect.asSome);
    const active = yield* ScopedRef.fromAcquire(open());
    const restartLock = yield* Semaphore.make(1);
    const restart = (relay?: V4WorkerOptions, originScript?: string) =>
      restartLock.withPermit(
        Effect.gen(function* () {
          // Release the first boot's SQLite handles before reopening its files.
          yield* ScopedRef.set(active, Effect.succeedNone);
          yield* ScopedRef.set(active, open(relay, originScript));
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
    const request = coordinatorRequest(
      Effect.map(
        resources,
        ({ namespace }) =>
          (scope, url, init) =>
            namespace.get(namespace.idFromName(scope)).fetch(url, init),
      ),
    );
    return yield* use({
      request,
      restart: restart(),
      // Reopen the same SQLite and R2 files with the production host.
      restartWithOrigin: bundle("./trusted.ts").pipe(
        Effect.flatMap((source) => restart(undefined, source)),
      ),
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
