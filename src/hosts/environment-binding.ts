import { Effect, Schema } from "effect";

import { State } from "../release/index.ts";
import { Policy } from "./access.ts";
import {
  operatorGuard,
  readerCancellation,
  type RecoveryWindow,
} from "./environment-clock.ts";
import {
  EnvironmentInput,
  type EnvironmentSession,
  EnvironmentRead,
  HeldGateway,
  ReleaseServingTime,
  releaseServingByHeader,
  recoveryReader,
} from "./environment-contract.ts";
import {
  releaseRecoveryInput,
  releaseUnread,
  readBytes,
} from "./gateway-input.ts";
import { GatewayPreflight } from "./platform-evidence.ts";
import { error } from "./preview-receipt.ts";
import { Origin } from "./release-origin.ts";
import { UpdateId } from "./runner.ts";

export interface EnvironmentBindings {
  readonly [recoveryReader]?: RecoveryWindow;
  readonly ENVIRONMENT_EPOCH?: string;
  readonly ENVIRONMENT_SCOPE?: string;
  readonly ENVIRONMENTS?: {
    getByName(name: string): { fetch(request: Request): Promise<Response> };
  };
  readonly ACCESS_POLICY: string;
}

export const configured = (env: EnvironmentBindings) =>
  recoveryReader in env ||
  env.ENVIRONMENT_EPOCH !== undefined ||
  env.ENVIRONMENT_SCOPE !== undefined ||
  env.ENVIRONMENTS !== undefined;

const strict = { onExcessProperty: "error" } as const;
const unavailable = () => error(503);
const decodePolicy = Schema.decodeEffect(Schema.fromJsonString(Policy));
// Keep the refusal path separate from successful replies, including
// JSON-RPC errors carried in HTTP 200. Only success needs a live window.
export function guardRecovery<E>(
  request: Request,
  window: RecoveryWindow | undefined,
  work: Effect.Effect<Response, E>,
) {
  // Admission owns revocation and unread input even if it rejects a
  // Pipeline handoff or is interrupted before this guard can start.
  if (
    !window ||
    typeof window.active !== "function" ||
    typeof window.close !== "function" ||
    typeof window.observeAbort !== "function" ||
    typeof window.timeout !== "function"
  )
    return Effect.fail(unavailable());
  const { signal } = request;
  const { close } = window;
  // Abort must interrupt stalled authorization and input as well as a
  // namespace read. Join the interrupted work before returning a refusal.
  return Effect.raceFirst(
    // A listener installed by the caller can stop propagation on the
    // source, but cannot suppress the private dependent signal.
    recoveryDisconnect(AbortSignal.any([signal]), close),
    Effect.suspend((): Effect.Effect<Response, E | Response> =>
      !signal.aborted && window.active() ? work : Effect.fail(unavailable()),
    ).pipe(
      Effect.flatMap((response) =>
        response.status === 200 || response.status === 202
          ? Effect.succeed(response)
          : Effect.fail(response),
      ),
      // The deadline or disconnect can interrupt a masked signing-key
      // lookup. Cancel any untouched input in parallel with that join.
      operatorGuard(close, Effect.never, releaseRecoveryInput(request)),
    ),
  ).pipe(
    window.timeout(close, (reader) => {
      const finish = window.observeAbort(readerCancellation(signal, reader));
      return (success) => {
        const admitted = finish(() => success);
        return success && !admitted ? unavailable() : undefined;
      };
    }),
    // Pipeline admission already owns unread input even if a pending
    // interrupt prevents this guard starting under the caller's mask.
    Effect.interruptible,
    Effect.onError(() => Effect.sync(close)),
  );
}

// A local recovery namespace returns one compact held record. Do not let
// Fetch strip a BOM or turn a partial or redirected reply into a new 200.
const heldWire = Schema.fromJsonString(HeldGateway);
export function recoveryDisconnect(signal: AbortSignal, close: () => void) {
  return Effect.callback<never, Response>((resume) => {
    const stop = () => {
      close();
      resume(Effect.fail(unavailable()));
    };
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
}
export function heldBytes(
  body: ReadableStream<Uint8Array>,
  limit: number,
  close: () => void,
  signal?: AbortSignal,
) {
  const read = readBytes(body, limit, close, unavailable);
  return signal
    ? Effect.raceFirst(recoveryDisconnect(signal, close), read)
    : read;
}
export const heldBody = Effect.fnUntraced(function* (
  reply: Pick<Response, "body" | "bodyUsed" | "status" | "redirected"> & {
    readonly headers: Pick<Headers, "get">;
  },
  window: Pick<RecoveryWindow, "close">,
  signal?: AbortSignal,
) {
  const { body, status, headers } = reply;
  if (
    signal?.aborted ||
    !body ||
    body.locked ||
    reply.bodyUsed ||
    status !== 200 ||
    reply.redirected ||
    !/^application\/json(?:;\s*charset=utf-8)?$/i.test(
      headers.get("content-type") ?? "",
    ) ||
    headers.get("cache-control") !== "no-store"
  ) {
    window.close();
    yield* releaseUnread(reply);
    return yield* Effect.fail(
      status === 403 || status === 409 ? error(status) : unavailable(),
    );
  }
  const bytes = yield* heldBytes(body, 16384, window.close, signal);
  return yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: () => {
      window.close();
      return unavailable();
    },
  });
});

// Keep the namespace Promise through interruption. A transport may ignore
// abort and return a streaming reply after the caller has stopped waiting.
const readNamespace = Effect.fnUntraced(function* (
  forward: (signal: AbortSignal) => Promise<Response>,
  window: RecoveryWindow,
  signal: AbortSignal,
) {
  let pending: Promise<Response> | undefined;
  const read = Effect.tryPromise({
    try: (signal) => {
      // Record ownership before host code can synchronously abort the caller.
      pending = Promise.resolve().then(() => forward(signal));
      return pending;
    },
    catch: unavailable,
  });
  return yield* read.pipe(
    Effect.flatMap((reply) =>
      reply.status !== 200 || window.active()
        ? heldBody(reply, window, signal)
        : Effect.fail(unavailable()),
    ),
    Effect.onError(() => {
      window.close();
      const reply = pending;
      return reply
        ? Effect.tryPromise({ try: () => reply, catch: unavailable }).pipe(
            Effect.flatMap(releaseUnread),
            Effect.ignore,
          )
        : Effect.void;
    }),
  );
});

export const environmentBinding = Effect.fn("environment.binding")(function* (
  env: EnvironmentBindings,
  req: Request,
) {
  if (!configured(env)) return;
  const recovery = recoveryReader in env;
  const window = env[recoveryReader];
  if (
    recovery &&
    (!window ||
      typeof window.active !== "function" ||
      typeof window.close !== "function" ||
      env.ENVIRONMENT_EPOCH !== undefined)
  )
    return yield* Effect.fail(unavailable());
  const namespace = env.ENVIRONMENTS;
  const project = (yield* decodePolicy(env.ACCESS_POLICY, strict).pipe(
    Effect.mapError(unavailable),
  )).changeScope;
  if (!namespace || !project) return yield* Effect.fail(unavailable());
  const scope = [project.organizationId, project.projectId, "production"].join(
    "/",
  );
  if (scope !== env.ENVIRONMENT_SCOPE) return yield* Effect.fail(unavailable());

  const send = Effect.fn("environment.call")(function* (
    path: string,
    body: string,
  ) {
    if (recovery && path !== "/_environment")
      return yield* Effect.fail(error(403));
    const headers = new Headers({ "Content-Type": "application/json" });
    if (path !== "/_serving") {
      const token = req.headers.get("Cf-Access-Jwt-Assertion");
      if (!token) return yield* Effect.fail(error(403));
      headers.set("Cf-Access-Jwt-Assertion", token);
      if (env.ENVIRONMENT_EPOCH !== undefined)
        headers.set("X-Laranja-Epoch", env.ENVIRONMENT_EPOCH);
    }
    const fetch = (signal: AbortSignal) => {
      const target = namespace.getByName(scope);
      const forward = target.fetch.bind(target);
      const request = new Request("https://coordinator.invalid" + path, {
        method: "POST",
        body,
        headers,
        ...(window && { redirect: "manual" as const }),
        signal: window ? AbortSignal.any([req.signal, signal]) : signal,
      });
      if (window && (!window.active() || request.signal.aborted))
        throw unavailable();
      return forward(request);
    };
    if (window)
      return {
        body: yield* readNamespace(fetch, window, req.signal),
        servingBy: null,
      };
    const result = yield* Effect.tryPromise({ try: fetch, catch: unavailable });
    if (!result.ok) return yield* Effect.fail(error(result.status));
    return yield* Effect.tryPromise({
      try: () =>
        result.text().then((body) => ({
          body,
          servingBy: result.headers.get(releaseServingByHeader),
        })),
      catch: unavailable,
    });
  });
  const invoke = Effect.fn("environment.view")(function* (
    action?: typeof EnvironmentInput.Type,
  ) {
    if (recovery && action) return yield* Effect.fail(error(403));
    const value = yield* send(
      "/_environment",
      action
        ? yield* Schema.encodeEffect(Schema.fromJsonString(EnvironmentInput))(
            action,
          ).pipe(Effect.mapError(unavailable))
        : "{}",
    );
    const view = yield* Schema.decodeEffect(
      Schema.fromJsonString(EnvironmentRead),
    )(value.body, strict).pipe(Effect.mapError(unavailable));
    if (view.scope !== scope || recovery !== "writes" in view)
      return yield* Effect.fail(unavailable());
    if ("writes" in view) {
      const expected = yield* Schema.encodeEffect(heldWire)(view).pipe(
        Effect.mapError(unavailable),
      );
      if (value.body !== expected) return yield* Effect.fail(unavailable());
    }
    return view;
  });
  const session: EnvironmentSession = {
    ...(window ? { recovery: true, closeRecovery: window.close } : {}),
    get: () =>
      window
        ? invoke().pipe(Effect.onError(() => Effect.sync(window.close)))
        : invoke(),
    act: (input) =>
      invoke(input).pipe(
        Effect.flatMap((view) =>
          "writes" in view ? Effect.fail(unavailable()) : Effect.succeed(view),
        ),
      ),
  };
  const readState = (path: "/_serving" | "/_status") =>
    send(path, "{}").pipe(
      Effect.flatMap(({ body, servingBy }) =>
        Schema.decodeEffect(Schema.fromJsonString(State))(body, strict).pipe(
          Effect.mapError(unavailable),
          Effect.map((state) => {
            const time = servingBy === null ? undefined : Number(servingBy);
            return {
              state,
              ...(Schema.is(ReleaseServingTime)(time)
                ? { servingBy: time }
                : {}),
            };
          }),
        ),
      ),
    );
  const origin = new URL(req.url).origin;
  const runnerSchema = Schema.Struct({
    origin: Origin,
    kind: Schema.Literal("runner"),
    id: UpdateId,
  });
  const runner = Effect.fn("environment.runnerPreflight")(function* (
    id: typeof UpdateId.Type,
  ) {
    const body = yield* Schema.encodeEffect(
      Schema.fromJsonString(runnerSchema),
    )({
      kind: "runner",
      id,
      origin: yield* Schema.decodeEffect(Origin)(origin).pipe(
        Effect.mapError(unavailable),
      ),
    }).pipe(Effect.mapError(unavailable));
    const reply = yield* Schema.decodeEffect(
      Schema.fromJsonString(runnerSchema),
    )((yield* send("/_platform", body)).body, strict).pipe(
      Effect.mapError(unavailable),
    );
    if (reply.id !== id || reply.origin !== origin)
      return yield* Effect.fail(error(409));
  });
  const gateway = Effect.fn("environment.gatewayPreflight")(function* (
    body: string,
  ) {
    const decode = Schema.decodeEffect(Schema.fromJsonString(GatewayPreflight));
    const input = yield* decode(body, strict).pipe(
      Effect.mapError(() => error(400)),
    );
    if (input.scope !== scope || input.origin !== origin)
      return yield* Effect.fail(error(409));
    const reply = yield* decode(
      (yield* send("/_platform", body)).body,
      strict,
    ).pipe(Effect.mapError(unavailable));
    if (!Schema.toEquivalence(GatewayPreflight)(reply, input))
      return yield* Effect.fail(error(409));
    return reply;
  });
  const status = readState("/_status");
  return {
    runner,
    gateway,
    session,
    status,
    state: status.pipe(Effect.map(({ state }) => state)),
    serving: readState("/_serving").pipe(Effect.map(({ state }) => state)),
  };
});
export type ConnectedEnvironment = Effect.Success<
  ReturnType<typeof environmentBinding>
>;
