import { Console, Effect, Schema } from "effect";

import {
  PlanError,
  ServiceRoot,
  Snapshots,
  type Revision,
} from "../preview-plan/index.ts";
import { Branch, fetchRevision, remoteHead } from "./git.ts";
import { agreement, candidate, persistent, waitForStop } from "./preview.ts";

const invalid = () => PlanError.make({ phase: "arguments" });
export const parseWatch = Effect.fn("watch.parse")(function* (
  args: readonly string[],
) {
  const [, path, rootFlag, site, branchFlag, name, ...flags] = args;
  if (
    !path ||
    rootFlag !== "--root" ||
    branchFlag !== "--branch" ||
    new Set(flags).size !== flags.length ||
    flags.some((f) => f !== "--json" && f !== "--once")
  )
    return yield* invalid();
  const root = yield* Schema.decodeUnknownEffect(ServiceRoot)(site).pipe(
    Effect.mapError(invalid),
  );
  const branch = yield* Schema.decodeUnknownEffect(Branch)(name).pipe(
    Effect.mapError(invalid),
  );
  return {
    path,
    root,
    branch,
    once: flags.includes("--once"),
    json: flags.includes("--json"),
  };
});

export const watch = Effect.fn("cli.watch")(function* (
  args: readonly string[],
) {
  const options = yield* parseWatch(args);
  const change = yield* agreement(options.path);
  const git = yield* Snapshots;
  let last: typeof Revision.Type | undefined;
  const poll = Effect.fn("watch.poll")(function* () {
    const head = yield* remoteHead(options.branch);
    if (head === last) return;
    const snapshot = yield* fetchRevision(head);
    const site = yield* candidate(options.root).pipe(
      Effect.provideService(Snapshots, {
        ...git,
        head: Effect.succeed(snapshot),
      }),
    );
    if ((yield* remoteHead(options.branch)) !== head)
      return yield* PlanError.make({ phase: "remote" });
    yield* persistent(change, site, true, options.json);
    last = head;
  });
  if (options.once) return yield* poll();
  const tick = poll().pipe(
    Effect.catchTag("PlanError", (e) =>
      Console.error(
        "Preview failed (" +
          e.phase +
          "). Retrying origin/" +
          options.branch +
          " in 30 seconds.",
      ),
    ),
    Effect.andThen(Effect.sleep("30 seconds")),
  );
  yield* Effect.raceFirst(waitForStop, Effect.forever(tick));
});
