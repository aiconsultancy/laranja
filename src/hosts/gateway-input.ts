import { Clock, Context, Effect, Stream } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { verificationClock } from "./verification-clock.ts";
const error = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
export const boundedBody = Effect.fn("gateway.boundedBody")(function* (
  request: Request,
  limit: number,
) {
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
    return yield* Effect.fail(error(400));
  const body = request.body;
  if (!body) return yield* Effect.fail(error(400));
  const bytes = new Uint8Array(size);
  let used = 0;
  yield* Stream.runForEach(
    Stream.fromReadableStream({
      evaluate: () => body,
      onError: () => error(400),
    }),
    (chunk) => {
      if (chunk.length > size - used) return Effect.fail(error(400));
      bytes.set(chunk, used);
      used += chunk.length;
      return Effect.void;
    },
  );
  if (used !== size) return yield* Effect.fail(error(400));
  return new TextDecoder().decode(bytes);
});
export const form = Effect.fn("gateway.form")(function* (
  request: Request,
  limit: number,
) {
  if (
    request.headers.get("Origin") !== new URL(request.url).origin ||
    request.headers.get("Sec-Fetch-Site") !== "same-origin"
  )
    return yield* Effect.fail(error(403));
  if (
    request.headers.get("Content-Type") !== "application/x-www-form-urlencoded"
  )
    return yield* Effect.fail(error(400));
  return new URLSearchParams(yield* boundedBody(request, limit));
});

export const commandBody = Effect.fn("gateway.commandBody")(function* (
  request: Request,
  limit: number,
) {
  const origin = request.headers.get("Origin");
  if (
    request.headers.get("X-Laranja-Command") !== "1" ||
    (origin !== null && origin !== new URL(request.url).origin)
  )
    return yield* Effect.fail(error(403));
  if (
    request.headers.get("content-type")?.split(";")[0]?.trim().toLowerCase() !==
    "application/json"
  )
    return yield* Effect.fail(error(415));
  return yield* boundedBody(request, limit);
});

// Limit cancellation to pre-dispatch work. Joining the losing fiber keeps
// cleanup inside the request without interrupting an unrelated write.
export function beforeDispatch<A, E, R>(
  request: Request,
  pending: Effect.Effect<A, E, R>,
) {
  const { signal } = request;
  const refused = Effect.fail(error(403));
  if (signal.aborted) return refused;
  const cancelled = Effect.callback<never, Response>((resume) => {
    const stop = () => resume(refused);
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
  return Effect.raceFirst(cancelled, pending).pipe(
    Effect.flatMap((value) =>
      signal.aborted ? refused : Effect.succeed(value),
    ),
  );
}

export const projectAccess = Effect.fnUntraced(function* <
  A extends { readonly sessionActiveAt: (time: number) => boolean },
>(
  request: Request,
  enabled: boolean,
  currentPolicy: () => string,
  authorize: (policy: string, request: Request) => Effect.Effect<A, Response>,
) {
  const policy = currentPolicy();
  const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
  const original = { currentPolicy, policy, assertion };
  const verify = authorize(policy, request);
  if (!enabled)
    return {
      actor: yield* verify,
      access: { ...original, verification: undefined },
    };
  const verification = verificationClock(yield* Clock.Clock, 0);
  return yield* Effect.gen(function* () {
    yield* verification.clock.currentTimeMillis;
    const actor = yield* beforeDispatch(
      request,
      verify.pipe(Effect.provideService(Clock.Clock, verification.clock)),
    );
    const now = verification.clock.currentTimeMillisUnsafe();
    if (
      !verification.validAt(actor.sessionActiveAt, now, now) ||
      request.signal.aborted
    )
      return yield* Effect.fail(error(403));
    return { actor, access: { ...original, verification } };
  }).pipe(Effect.catchDefect(() => Effect.fail(error(403))));
});

// Before a reader takes ownership, the request owner releases an
// unread stream. Once consumed, the Effect stream joins its own finalizer.
export function releaseUnread(request: Request) {
  return Effect.suspend(() => {
    const body = request.body;
    if (!body || request.bodyUsed || body.locked) return Effect.void;
    return Effect.tryPromise({
      try: () => body.cancel(),
      catch: () => error(403),
    }).pipe(Effect.ignore);
  });
}

export function checkedInput<A>(
  request: Request,
  current: (() => boolean) | undefined,
  input: Effect.Effect<A, Response>,
) {
  if (!current) return input;
  return beforeDispatch(request, input).pipe(
    Effect.flatMap((value) =>
      current() && !request.signal.aborted
        ? Effect.succeed(value)
        : Effect.fail(error(403)),
    ),
  );
}

// Single-use transport. Refuse even a synchronous clone before it
// can create a second branch outside the CLI's cancellation scope.
export const pipelineMarker = "X-Laranja-Pipeline-CLI";
export class PipelineRequest extends Request {
  override clone(): never {
    throw PlanError.make({ phase: "access" });
  }
}

// A CLI invocation can receive the final grant check for its own
// response. Ordinary gateway requests have no local output sink.
export const PipelineHandoff = Context.Reference<
  | {
      accept: (
        request: Request,
        caller: Effect.Success<typeof Effect.fiber>,
      ) => boolean;
      release: (request: Request) => Effect.Effect<void>;
      current: () => boolean;
      retain: (
        request: Request,
        response: Response,
        current: () => boolean,
      ) => boolean;
    }
  | undefined
>("laranja/hosts/PipelineHandoff", { defaultValue: () => undefined });

// A fresh runtime drops the local handoff. The request still belongs to
// the CLI and cannot become an ordinary project request in that runtime.
// Capture ownership once in acquire, before interruption can skip cleanup.
export function admitPipeline<A, E>(
  request: Request,
  installed: boolean,
  scoped: boolean,
  handle: Effect.Effect<A, E>,
) {
  const admission = Effect.gen(function* () {
    const handoff = yield* PipelineHandoff;
    const caller = yield* Effect.fiber;
    const accepted = yield* Effect.try({
      try: () =>
        handoff
          ? handoff.accept(request, caller) && installed
          : !(request instanceof PipelineRequest) &&
            (!request.headers.has(pipelineMarker) ||
              new URL(request.url).pathname !== "/p/project"),
      catch: () => error(403),
    }).pipe(Effect.orElseSucceed(() => false));
    return { accepted, handoff };
  });
  return Effect.acquireUseRelease(
    admission,
    ({ accepted }): Effect.Effect<A, E | Response> =>
      accepted ? handle : Effect.fail(error(403)),
    ({ accepted, handoff }) => {
      if (!accepted && handoff) return handoff.release(request);
      return !accepted || scoped ? releaseUnread(request) : Effect.void;
    },
  );
}

// Sync checks deferred interruption before the next continuation.
export function deliverResponse(ready: Response | (() => Response)) {
  return typeof ready === "function"
    ? Effect.interruptible(Effect.sync(ready))
    : Effect.succeed(ready);
}
