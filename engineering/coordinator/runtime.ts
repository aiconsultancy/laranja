import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

import { Effect, Option, Schema, ScopedRef, Semaphore } from "effect";
import {
  Miniflare,
  convertV4MiniflareOptions,
  Response as MiniflareResponse,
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

const bundle = Effect.fnUntraced(function* (
  trusted: boolean,
  profile?: "lose-provider-reply" | "serving" | "origin",
) {
  const host =
    profile === "origin"
      ? "./trusted.ts"
      : trusted
        ? "./trusted-fixture.ts"
        : "./unsigned-fixture.ts";
  const entry =
    profile === "serving"
      ? "./serving-fixture.ts"
      : profile === "lose-provider-reply"
        ? "./lost-reply-fixture.ts"
        : host;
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

const binding = "ENVIRONMENT";

const boot = Effect.fn("coordinatorRuntime.boot")(function* (
  script: string,
  directory: string,
  jwks?: string,
  handoverScope?: typeof Scope.Type,
  origin = false,
) {
  const runtime = yield* Effect.acquireRelease(
    Effect.try({
      try: () =>
        new Miniflare({
          ...convertV4MiniflareOptions({
            modules: true,
            script,
            host: "127.0.0.1",
            cf: false,
            compatibilityDate: "2026-01-01",
            compatibilityFlags: ["nodejs_compat"],
            r2Buckets: origin
              ? ["STORE", "CONTROL", "PROVIDER"]
              : ["STORE", "CONTROL"],
            bindings: handoverScope ? { HANDOVER: handoverScope } : {},
            outboundService: (request) =>
              jwks !== undefined &&
              request.method === "GET" &&
              request.url === fixtureIssuer + "/cdn-cgi/access/certs"
                ? new MiniflareResponse(jwks)
                : new MiniflareResponse(null, { status: 403 }),
            d1Databases: ["INDEX"],
            durableObjects: {
              ...(origin
                ? {}
                : {
                    PROVIDER: { className: "TrialProvider", useSQLite: true },
                  }),
              [binding]: {
                className:
                  jwks === undefined ? "EnvironmentHost" : "TrustedHost",
                useSQLite: true,
              },
            },
          }),
          resourcePersistencePath: directory,
        }),
      catch: (cause) => CoordinatorRuntimeError.make({ phase: "boot", cause }),
    }),
    (runtime) => attempt("dispose", () => runtime.dispose()).pipe(Effect.orDie),
  );
  const namespace = yield* attempt("boot", () =>
    runtime.getDurableObjectNamespace(binding),
  );
  return { runtime, namespace };
});

export function withRuntime<A, E, R>(
  use: (runtime: CoordinatorRuntime) => Effect.Effect<A, E, R>,
  jwks?: string,
  handoverScope?: typeof Scope.Type,
  profile?: "lose-provider-reply" | "serving" | "origin",
): Effect.Effect<A, E | CoordinatorRuntimeError, R> {
  return Effect.gen(function* () {
    const directory = yield* Effect.acquireRelease(
      attempt("directory", () => mkdtemp(join(tmpdir(), "laranja-workerd-"))),
      (directory) =>
        attempt("dispose", () =>
          rm(directory, { force: true, recursive: true }),
        ).pipe(Effect.orDie),
    );
    const script = yield* bundle(jwks !== undefined, profile);
    const open = boot(
      script,
      directory,
      jwks,
      handoverScope,
      profile === "origin",
    ).pipe(Effect.asSome);
    const active = yield* ScopedRef.fromAcquire(open);
    const restartLock = yield* Semaphore.make(1);
    const restart = restartLock.withPermit(
      Effect.gen(function* () {
        // Release the first boot's SQLite handles before reopening its files.
        yield* ScopedRef.set(active, Effect.succeedNone);
        yield* ScopedRef.set(active, open);
      }).pipe(Effect.uninterruptible),
    );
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
      restart,
      origin: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getR2Bucket("PROVIDER")),
        ),
      ),
      provider: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () =>
            runtime.getDurableObjectNamespace("PROVIDER"),
          ),
        ),
      ),
      database: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getD1Database("INDEX")),
        ),
      ),
      control: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getR2Bucket("CONTROL")),
        ),
      ),
      bucket: resources.pipe(
        Effect.flatMap(({ runtime }) =>
          attempt("request", () => runtime.getR2Bucket("STORE")),
        ),
      ),
    });
  }).pipe(Effect.scoped);
}
