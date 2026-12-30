import { Cause, Clock, Context, Effect, Stream } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { verificationClock } from "./verification-clock.ts";

const error = (status: number) =>
  new Response(null, { status, headers: { "Cache-Control": "no-store" } });
// A held reader owns one intact stream. Never take a caller's lock or
// interpret the remaining suffix as a complete command.
export function requestBody(request: Request, closeRecovery?: () => void) {
  const body = request.body;
  if (closeRecovery && (request.bodyUsed || body?.locked)) {
    closeRecovery();
    return null;
  }
  return body;
}

// A rejected request or reply can still own an open stream. Never take a
// caller's lock, and join cancellation before releasing the request.
export const releaseUnread = Effect.fnUntraced(function* (
  message: Pick<Response, "body" | "bodyUsed">,
) {
  const { body } = message;
  if (body && !message.bodyUsed && !body.locked)
    yield* Effect.tryPromise({
      try: () => body.cancel(),
      catch: () => error(503),
    }).pipe(Effect.ignore, Effect.uninterruptible);
});

// A recovery Request subclass may throw from body or bodyUsed. Use the
// native slots only for cleanup, never to continue processing a failed read.
export function releaseRecoveryInput(request: Request) {
  return releaseUnread(request).pipe(
    Effect.catchDefect(() =>
      Effect.suspend(() => {
        const body: unknown = Reflect.get(Request.prototype, "body", request);
        const used: unknown = Reflect.get(
          Request.prototype,
          "bodyUsed",
          request,
        );
        return body instanceof ReadableStream && used === false
          ? releaseUnread({ body, bodyUsed: false })
          : Effect.void;
      }),
    ),
    // A proxy or foreign request may have no native slots in this realm.
    // Without a readable ownership check we cannot safely join its stream.
    // Keep the original refusal and leave that cleanup with its owner.
    Effect.catchDefect(() => Effect.void),
  );
}

// Read only intrinsic slots. A producer may shadow getters or supply a
// different prototype, including a proxy with side effects.
const bufferPrototype: unknown =
  typeof Buffer === "undefined" ? undefined : Buffer.prototype;
const typedArray = Reflect.getPrototypeOf(Uint8Array.prototype);
const slot = (key: PropertyKey) =>
  typedArray && Reflect.getOwnPropertyDescriptor(typedArray, key)?.get;
const lengthOf = slot("length");
const nameOf = slot(Symbol.toStringTag);
const offsetOf = slot("byteOffset");
const bufferOf = slot("buffer");
const bufferLength = Reflect.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "byteLength",
)?.get;
const resizable = Reflect.getOwnPropertyDescriptor(
  ArrayBuffer.prototype,
  "resizable",
)?.get;

function fixedBuffer(value: unknown): value is ArrayBuffer {
  // The ArrayBuffer getter rejects shared storage, including growable buffers.
  return (
    typeof bufferLength?.call(value) === "number" &&
    resizable?.call(value) !== true
  );
}

// Use a fixed view of the exact range, including the offset of a pooled Buffer.
// Detached, shared and resizable storage cannot supply a stable byte range.
export function chunkBytes(chunk: unknown) {
  try {
    if (!ArrayBuffer.isView(chunk) || nameOf?.call(chunk) !== "Uint8Array")
      return "non-byte";
    // A view cannot be a proxy. Compare only its immediate prototype by
    // identity, without inspecting a producer-supplied prototype or getter.
    const prototype = Reflect.getPrototypeOf(chunk);
    if (prototype !== Uint8Array.prototype && prototype !== bufferPrototype)
      return "invalid";
    const buffer: unknown = bufferOf?.call(chunk);
    const offset: unknown = offsetOf?.call(chunk);
    const length: unknown = lengthOf?.call(chunk);
    if (
      Object.hasOwn(chunk, "length") ||
      !fixedBuffer(buffer) ||
      typeof offset !== "number" ||
      typeof length !== "number"
    )
      return "invalid";
    return new Uint8Array(buffer, offset, length);
  } catch {
    return "invalid";
  }
}

export function copyChunk(bytes: Uint8Array, offset: number, chunk: unknown) {
  const view = chunkBytes(chunk);
  if (typeof view === "string") return view;
  const length = view.length;
  if (length > bytes.length - offset) return "overflow";
  try {
    bytes.set(view, offset);
    return offset + length;
  } catch {
    return "invalid";
  }
}

export const readBytes = Effect.fnUntraced(function* (
  body: ReadableStream<Uint8Array>,
  limit: number,
  close: (() => void) | undefined,
  malformed: () => Response,
  overflow: () => Response = malformed,
) {
  const bytes = new Uint8Array(limit);
  let used = 0;
  let refuse = malformed;
  const fail = () => {
    close?.();
    return refuse();
  };
  const read = Stream.runForEach(
    Stream.fromReadableStream({ evaluate: () => body, onError: fail }),
    (chunk) => {
      const next = copyChunk(bytes, used, chunk);
      if (typeof next !== "number") {
        if (next === "overflow" || (!close && next === "non-byte"))
          refuse = overflow;
        return Effect.fail(fail());
      }
      used = next;
      return Effect.void;
    },
  );
  // A rejecting cancellation can replace the original typed failure with
  // a private defect. Keep its public refusal and preserve interruption.
  yield* close
    ? read.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          () => Effect.fail(fail()),
        ),
      )
    : read;
  return bytes.subarray(0, used);
});

export const boundedBody = Effect.fn("gateway.boundedBody")(function* (
  request: Request,
  limit: number,
  closeRecovery?: () => void,
) {
  const size = Number(request.headers.get("content-length"));
  if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
    return yield* Effect.fail(error(400));
  const body = requestBody(request, closeRecovery);
  if (!body) return yield* Effect.fail(error(400));
  const bytes = yield* readBytes(body, size, closeRecovery, () => error(400));
  if (bytes.length !== size) return yield* Effect.fail(error(400));
  if (closeRecovery)
    return yield* Effect.try({
      try: () =>
        new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
          bytes,
        ),
      catch: () => error(400),
    });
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
  closeRecovery?: () => void,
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
  return yield* boundedBody(request, limit, closeRecovery);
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
  profile:
    | { installed: boolean; scoped: boolean }
    | { closeRecovery: () => void },
  handle: Effect.Effect<A, E>,
) {
  const recovery = "closeRecovery" in profile;
  const admission = Effect.gen(function* () {
    const handoff = yield* PipelineHandoff;
    const caller = yield* Effect.fiber;
    const accepted = yield* Effect.try({
      try: () =>
        handoff
          ? handoff.accept(request, caller) && !recovery && profile.installed
          : !(request instanceof PipelineRequest) &&
            (!request.headers.has(pipelineMarker) ||
              (!recovery && new URL(request.url).pathname !== "/p/project")),
      catch: () => error(403),
    }).pipe(Effect.orElseSucceed(() => false));
    return { accepted, handoff };
  });
  return Effect.acquireUseRelease(
    admission,
    ({ accepted }): Effect.Effect<A, E | Response> =>
      accepted ? handle : Effect.fail(error(403)),
    ({ accepted, handoff }, exit) => {
      // Admission can refuse or be interrupted before the recovery guard
      // starts. Revoke before joining either side of a substituted request.
      const abandon = recovery && exit._tag === "Failure";
      if (abandon) profile.closeRecovery();
      if (!accepted && handoff) return handoff.release(request);
      if (recovery)
        return abandon ? releaseRecoveryInput(request) : Effect.void;
      return !accepted || profile.scoped ? releaseUnread(request) : Effect.void;
    },
  );
}

// Sync checks deferred interruption before the next continuation.
export function deliverResponse(ready: Response | (() => Response)) {
  return typeof ready === "function"
    ? Effect.interruptible(Effect.sync(ready))
    : Effect.succeed(ready);
}
