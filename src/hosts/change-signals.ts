import { Cause, Context, Effect, Exit } from "effect";

// Interruption can supersede an ordinary failure in the outer CLI handler.
// Keep the exit status for a failed cleanup local to this invocation.
export const CleanupFailed = Context.Reference<Effect.Effect<void>>(
  "laranja/hosts/CleanupFailed",
  { defaultValue: () => Effect.void },
);

export async function withChangeSignals<E>(
  command: Effect.Effect<number, E>,
  run: (
    program: Effect.Effect<number, E>,
    signal: AbortSignal,
  ) => Promise<Exit.Exit<number, E>>,
): Promise<number> {
  const controller = new AbortController();
  let interrupted: number | undefined;
  const stop = (code: number) => {
    if (interrupted !== undefined) return;
    interrupted = code;
    controller.abort();
  };
  const onInterrupt = () => stop(130);
  const onTerminate = () => stop(143);
  process.on("SIGINT", onInterrupt);
  process.on("SIGTERM", onTerminate);
  try {
    // Keep both handlers installed while the interrupted command releases its grants.
    let cleanupFailed = false;
    const program = Effect.provideService(
      command,
      CleanupFailed,
      Effect.sync(() => {
        cleanupFailed = true;
      }),
    );
    const exit = await run(program, controller.signal);
    if (cleanupFailed) return 1;
    if (Exit.isSuccess(exit)) return exit.value;
    if (interrupted !== undefined && Cause.hasInterruptsOnly(exit.cause))
      return interrupted;
    throw Cause.squash(exit.cause);
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}
