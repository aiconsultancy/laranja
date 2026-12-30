import {
  Cause,
  type Clock,
  type Fiber,
  Effect,
  Scheduler,
  Schema,
  Scope,
} from "effect";

import { Timestamp } from "./diagnostic-time.ts";

export type OperatorClock = Pick<
  Clock.Clock,
  "monotonicTimeNanosUnsafe" | "currentTimeMillisUnsafe"
>;

// Read elapsed time first so even suspension during the checkpoint counts.
export function operatorCheckpoint(clock: OperatorClock) {
  const tick = clock.monotonicTimeNanosUnsafe();
  const wall = clock.currentTimeMillisUnsafe();
  return { tick, wall } as const;
}

// The independent host supplies a monotonic clock that counts suspension.
// Start once, before waiting for input. A correction between wall samples
// must never extend the lifetime of a grant or confirmation.
function clockSamples(
  clock: OperatorClock,
  start: ReturnType<typeof operatorCheckpoint>,
) {
  let previousTick = start.tick;
  let previousWall = start.wall;
  let offset = BigInt(previousWall) * 1_000_000n - previousTick;
  let valid = true;
  return () => {
    if (!valid) return;
    // A thrown read or a backwards step invalidates every later sample.
    valid = false;
    const before = clock.monotonicTimeNanosUnsafe();
    const now = clock.currentTimeMillisUnsafe();
    const after = clock.monotonicTimeNanosUnsafe();
    if (
      typeof before !== "bigint" ||
      typeof after !== "bigint" ||
      !Number.isSafeInteger(now) ||
      before < previousTick ||
      after < before ||
      now < previousWall
    )
      return;
    // Include a pause during the wall read without adding past sampling
    // delays again. Each observation can only shorten the session.
    const sampled = BigInt(now) * 1_000_000n - before;
    if (sampled > offset) offset = sampled;
    const latest = Number((after + offset + 999_999n) / 1_000_000n);
    previousTick = after;
    previousWall = now;
    valid = true;
    return { before, after, now, latest };
  };
}

function eligibility(
  sample: ReturnType<typeof clockSamples>,
  pending: ReadonlySet<Pending>,
) {
  let valid = true;
  return (activeAt: (milliseconds: number) => boolean) => {
    if (!valid) return false;
    valid = false;
    const reading = sample();
    if (!reading) return false;
    for (const stage of pending)
      if (!onTime(stage, reading.after)) return false;
    valid = activeAt(reading.now) && activeAt(reading.latest);
    return valid;
  };
}

export function operatorWindow(
  clock: OperatorClock,
  start = operatorCheckpoint(clock),
) {
  return eligibility(clockSamples(clock, start), new Set());
}

export const recoveryWindowMs = 30_000;

type Pending = { readonly start: bigint };
export function readerCancellation(
  source: AbortSignal,
  reader: Fiber.Fiber<unknown, unknown>,
) {
  // Pinned Effect 4.2.1 records interruption synchronously, even while
  // masked. Fiber.pollUnsafe and exit observers see only completion.
  // Missing or changed runtime state must withhold every shared reply.
  return {
    get aborted() {
      const cause = Object.getOwnPropertyDescriptor(
        reader,
        "_interruptedCause",
      );
      return (
        source.aborted ||
        !cause ||
        !Object.hasOwn(cause, "value") ||
        cause.value !== undefined
      );
    },
  };
}

// A request can own an additional synchronous admission check. Acquire it
// with the deadline and decide before removing it. An undefined result
// preserves the exit. A returned error refuses delivery.
type DeadlineCheck<E> = (
  reader: Fiber.Fiber<unknown, unknown>,
) => (success: boolean) => E | undefined;
const onTime = ({ start }: Pending, tick: bigint) =>
  tick >= start && tick - start < 10_000_000_000n;

// Construct once under operator custody, before opening any readers. Share
// the same instance across sessions. A host notification cannot reopen it.
export function recoveryWindow(
  clock: OperatorClock,
  checkpoint: ReturnType<typeof operatorCheckpoint>,
  authorityExpires: typeof Timestamp.Type,
  authorized: (now: typeof Timestamp.Type) => boolean,
) {
  const valid = Schema.is(Timestamp);
  const last =
    valid(checkpoint.wall) && valid(authorityExpires)
      ? Math.min(checkpoint.wall + recoveryWindowMs, authorityExpires - 1)
      : 0;
  // A sibling may reach delivery while another producer is still joining
  // and its timer hasn't fired. Include every outstanding deadline.
  const pending = new Set<Pending>();
  // Deadline and delivery samples must advance the same high-water marks.
  const sample = clockSamples(clock, checkpoint);
  const inWindow = eligibility(sample, pending);
  let closed = !last;
  let notificationFailed = false;
  // An earlier abort listener can attempt sibling delivery before the
  // protected listener runs. Observe the source state on every admission.
  const signals = new Set<{ source: Pick<AbortSignal, "aborted"> }>();
  const close = () => {
    closed = true;
    signals.clear();
  };
  const open = () => {
    if (closed) return false;
    for (const { source } of signals)
      if (source.aborted) {
        close();
        return false;
      }
    return true;
  };
  // A callback can interrupt its own fiber and attempt synchronous
  // sibling delivery before Effect can report that interruption. Never
  // admit a second reader during an unfinished authority decision.
  let deciding = false;
  const decide = (
    check: () => boolean,
    eligible: (now: typeof Timestamp.Type) => boolean = () => true,
  ) => {
    if (deciding) return false;
    deciding = true;
    let admitted = false;
    try {
      admitted =
        check() &&
        open() &&
        inWindow(
          (now) =>
            valid(now) && now <= last && authorized(now) && eligible(now),
        ) &&
        open();
      return admitted;
    } finally {
      deciding = false;
      if (!admitted) close();
    }
  };
  const active = (eligible?: (now: typeof Timestamp.Type) => boolean) =>
    decide(() => true, eligible);
  return Object.freeze({
    observeAbort(source: Pick<AbortSignal, "aborted">) {
      // Multiple requests can share a signal and finish independently.
      const entry = { source };
      if (!closed) signals.add(entry);
      // Keep the source registered while the last authority and clock
      // checks run. A synchronous disconnect can attempt sibling delivery.
      let used = false;
      return (check: () => boolean) => {
        if (used || !signals.has(entry)) return false;
        used = true;
        let admitted = false;
        try {
          admitted = decide(check);
          return admitted;
        } finally {
          if (!admitted) close();
          signals.delete(entry);
        }
      };
    },
    timeout: <E = never>(refuse: () => void, begin?: DeadlineCheck<E>) =>
      operatorTimeout(sample, refuse, pending, active, begin),
    active,
    close,
    notify: (refuse: () => void) => {
      close();
      try {
        refuse();
        return true;
      } catch {
        notificationFailed = true;
        refuse();
        return false;
      }
    },
    get notificationFailed() {
      return notificationFailed;
    },
  });
}
export type RecoveryWindow = ReturnType<typeof recoveryWindow>;

// Stop queued clients before notifying the host. A failed notification is
// still an error, even if the immediate retry succeeds.
export function refuseOperator(host: {
  readonly window: RecoveryWindow;
  readonly refuse: () => void;
}) {
  return host.window.notify(() => host.refuse());
}

// A callback in the masked release can interrupt its own fiber. Process
// that interruption before a queued sibling can run. Restrict the
// no-yield region to a synchronous verdict and the interruption check.
// All transport, cancellation and joins must have completed already.
// On Effect upgrades rerun the scheduler probes in hold-recovery-input
// and environment-recovery-authorization. Deferred interruption must
// close the window before the scheduler can yield again.
function finalAdmission<E>(close: () => void, decide: () => E | undefined) {
  // Process cancellation even if it made the synchronous verdict refuse.
  // Preserve the interrupt alone instead of adding a service failure.
  return Effect.sync(decide).pipe(
    Effect.tap(Effect.interruptible(Effect.void)),
    Effect.flatMap((failure) =>
      failure === undefined ? Effect.void : Effect.fail(failure),
    ),
    Effect.onError(() => Effect.sync(close)),
    Effect.provideService(Scheduler.PreventSchedulerYield, true),
  );
}

// Keep a separate observer alive through uninterruptible cleanup. On
// cancellation it can refuse immediately while raceFirst still joins work.
// Cleanup belongs to interruption of the watcher. An alarm that wins the
// race must perform its own refusal, as operatorTimeout does.
// When upgrading Effect, rerun the blocked-finalizer tests to verify that
// raceFirst still interrupts the watcher before waiting for its sibling.
export const operatorGuard =
  <T = never>(
    refuse: () => void,
    alarm: Effect.Effect<never, T> = Effect.never,
    cleanup: Effect.Effect<void> = Effect.void,
  ) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.suspend(() => {
      let succeeded = false;
      const watch = alarm.pipe(
        Effect.onInterrupt(() =>
          Effect.suspend(() => {
            if (succeeded) return Effect.void;
            refuse();
            return cleanup;
          }),
        ),
      );
      return Effect.raceFirst(
        watch,
        work.pipe(
          Effect.map((value) => {
            succeeded = true;
            return value;
          }),
        ),
      );
    });

// Effect 4.2 reports aggregate scope failure only after every join. Observe
// each registered join before the next can stall. Private work inside a
// single join still needs the operator's own early failure notification.
// On Effect upgrades verify Scope.State storage and rerun the blocked
// finalizer cases in tests/environment-recovery-sharing.test.ts.
type Join = NonNullable<Scope.State.Open["finalizer"]>;
export const operatorScope =
  (refuse: () => void, active: () => boolean) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) => {
    // Check between joins. A later finalizer can rewind the clock before
    // the scope returns. Refusal must not skip the remaining joins.
    const checkpoint = Effect.sync(() => {
      if (!active()) refuse();
    });
    return Effect.acquireUseRelease(
      Scope.make(),
      (scope) => Scope.provide(work, scope).pipe(Effect.tap(checkpoint)),
      (scope, exit) => {
        const observe =
          (join: Join): Join =>
          (result) =>
            Effect.suspend(() => join(result)).pipe(
              Effect.tap(checkpoint),
              Effect.onError(() => Effect.sync(refuse)),
            );
        const state = scope.state;
        if (state._tag === "Open") {
          if (state.finalizer) state.finalizer = observe(state.finalizer);
          if (state.finalizers)
            for (const [key, join] of state.finalizers)
              state.finalizers.set(key, observe(join));
        }
        // Keep Effect's order, exit and failure aggregation. Close immediately
        // in this uninterruptible release so no registration can slip between.
        return Scope.closeUnsafe(scope, exit) ?? Effect.void;
      },
    );
  };

// Own the producer scope so the same elapsed budget covers the result
// and its join. A delayed timer must not leave the window open on either
// side of a blocking finalizer.
const operatorTimeout =
  <Failure>(
    sample: ReturnType<typeof clockSamples>,
    refuse: () => void,
    pending: Set<Pending>,
    active: () => boolean,
    begin?: DeadlineCheck<Failure>,
  ) =>
  <A, E, R>(work: Effect.Effect<A, E, R>) =>
    Effect.acquireUseRelease(
      Effect.withFiber((reader) => {
        const reading = sample();
        if (!reading) {
          refuse();
          return Effect.fail(new Cause.TimeoutError());
        }
        const stage = { start: reading.before, finish: begin?.(reader) };
        pending.add(stage);
        return Effect.succeed(stage);
      }),
      (stage) => {
        const elapsed = () => {
          refuse();
          return Effect.fail(new Cause.TimeoutError());
        };
        const check = Effect.suspend(() => {
          const reading = sample();
          return reading && onTime(stage, reading.after)
            ? Effect.void
            : elapsed();
        });
        return work.pipe(
          Effect.tap(check),
          Effect.onError(() => Effect.sync(refuse)),
          operatorScope(refuse, active),
          operatorGuard(
            refuse,
            Effect.sleep("10 seconds").pipe(Effect.andThen(elapsed)),
          ),
          Effect.tap(check),
        );
      },
      (stage, exit) => {
        const { finish } = stage;
        const release = Effect.sync(() => {
          pending.delete(stage);
        });
        return finish
          ? finalAdmission(refuse, () => finish(exit._tag === "Success")).pipe(
              Effect.ensuring(release),
            )
          : release;
      },
    );
