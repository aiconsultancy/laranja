import { Clock, Effect, Fiber } from "effect";
import { customFetch, type RemoteJWKSetOptions } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { verificationClock } from "../../src/hosts/verification-clock.ts";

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
          const samples = verificationClock(yield* Clock.Clock, 0);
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
                }).then((response) =>
                  response.arrayBuffer().then((bytes) => {
                    // Pin completion of the trusted body before jose can
                    // yield for signature verification and miss a rewind.
                    samples.clock.currentTimeMillisUnsafe();
                    return response.status === 200
                      ? new Response(bytes)
                      : new Response(null, { status: 403 });
                  }),
                ),
            },
            "tracked",
          );
          // Close the signal scope first, then join the verification in the
          // outer scope. Never report cancellation with a key read in flight.
          yield* samples.clock.currentTimeMillis;
          const verifying = yield* Effect.forkIn(
            verify(raw, request, onVerifiedTime).pipe(
              Effect.provideService(Clock.Clock, samples.clock),
              Effect.uninterruptible,
            ),
            pending,
          );
          const actor = yield* Fiber.join(verifying);
          const now = yield* samples.clock.currentTimeMillis;
          if (
            !samples.validAt(actor.sessionActiveAt, now, now) ||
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
