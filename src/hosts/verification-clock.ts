import { type Clock, Effect } from "effect";

// Per signed request only. Remember the signed verification window from
// the verifier's first clock read through the initial grant. A subsequent
// policy check and SQLite write can both be earlier after a clock reset.
export function verificationClock(source: Clock.Clock, leadMs: number) {
  let first: number | undefined;
  let last = 0;
  let ordered = true;
  function sample(time: number) {
    const now = time + leadMs;
    first ??= now;
    ordered &&= Number.isSafeInteger(now) && now >= last;
    last = now;
    return now;
  }
  // An adapter may handle a failed sample itself. A subsequent successful
  // sample must never restore the verification window.
  const clock: Clock.Clock = {
    currentTimeMillis: Effect.map(source.currentTimeMillis, sample).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          ordered = false;
        }),
      ),
    ),
    currentTimeMillisUnsafe: () => {
      try {
        return sample(source.currentTimeMillisUnsafe());
      } catch (cause) {
        ordered = false;
        throw cause;
      }
    },
    currentTimeNanos: source.currentTimeNanos,
    currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
    monotonicTimeNanos: source.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
    sleep: (duration) => source.sleep(duration),
  };
  return {
    clock,
    validAt(
      sessionActiveAt: (time: number) => boolean,
      checkedAt: number,
      recordedAt: number,
    ) {
      return (
        first !== undefined &&
        ordered &&
        Number.isSafeInteger(checkedAt) &&
        Number.isSafeInteger(recordedAt) &&
        last <= checkedAt &&
        checkedAt <= recordedAt &&
        sessionActiveAt(first) &&
        sessionActiveAt(recordedAt)
      );
    },
  };
}
