import { Cause, Exit } from "effect";

export async function withChangeSignals<E>(
  run: (signal: AbortSignal) => Promise<Exit.Exit<number, E>>,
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
    const exit = await run(controller.signal);
    if (Exit.isSuccess(exit)) return exit.value;
    if (interrupted !== undefined && Cause.hasInterruptsOnly(exit.cause))
      return interrupted;
    throw Cause.squash(exit.cause);
  } finally {
    process.off("SIGINT", onInterrupt);
    process.off("SIGTERM", onTerminate);
  }
}
