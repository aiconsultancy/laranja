import { Clock, Effect, Fiber } from "effect";
import { customFetch, type RemoteJWKSetOptions } from "jose";

import { verifier } from "../../src/hosts/access.ts";

// Offline host only. Give each verification its own key lookup. Aborting
// that request cannot tear down another caller's in-flight operation.
// The supplied transport must honour abort through body consumption.
export function pipelineAccess(
  load: NonNullable<RemoteJWKSetOptions[typeof customFetch]>,
): ReturnType<typeof verifier> {
  return (raw, request, onVerifiedTime) =>
    Effect.scopedWith((pending) =>
      Effect.scoped(
        Effect.gen(function* () {
          const interrupted = yield* Effect.abortSignal;
          const verify = verifier(
            {
              [customFetch]: (url, options) =>
                load(url, {
                  ...options,
                  signal: AbortSignal.any([
                    options.signal,
                    request.signal,
                    interrupted,
                  ]),
                }),
            },
            "tracked",
          );
          // Close the signal scope first, then join the verification in the
          // outer scope. Never report cancellation with a key read in flight.
          const began = yield* Clock.currentTimeMillis;
          const verifying = yield* Effect.forkIn(
            verify(raw, request, onVerifiedTime).pipe(Effect.uninterruptible),
            pending,
          );
          const actor = yield* Fiber.join(verifying);
          const now = yield* Clock.currentTimeMillis;
          if (
            !Number.isSafeInteger(began) ||
            !Number.isSafeInteger(now) ||
            now < began ||
            !actor.sessionActiveAt(began) ||
            !actor.sessionActiveAt(now) ||
            request.signal.aborted
          )
            return yield* Effect.fail(
              new Response(null, {
                status: 403,
                headers: { "Cache-Control": "no-store" },
              }),
            );
          return actor;
        }),
      ),
    );
}
