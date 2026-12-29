import { Effect } from "effect";
import { customFetch, type RemoteJWKSetOptions } from "jose";

import { verifier } from "../../src/hosts/access.ts";

// Offline host only. Give each verification its own key lookup. Aborting
// that request cannot tear down another caller's in-flight operation.
// The supplied transport must honour abort through body consumption.
export function pipelineAccess(
  load: NonNullable<RemoteJWKSetOptions[typeof customFetch]>,
): ReturnType<typeof verifier> {
  return Effect.fnUntraced(function* (raw, request, onVerifiedTime) {
    const verify = verifier(
      {
        [customFetch]: (url, options) =>
          load(url, {
            ...options,
            signal: AbortSignal.any([options.signal, request.signal]),
          }),
      },
      "tracked",
    );
    // Wait for the transport to settle on disconnect or jose timeout.
    return yield* verify(raw, request, onVerifiedTime).pipe(
      Effect.uninterruptible,
    );
  });
}
