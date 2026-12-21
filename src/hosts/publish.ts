import { Console, Effect, Fiber, Schema } from "effect";

import {
  BuildReceipt,
  CloudReceipt,
  PlanError,
} from "../preview-plan/index.ts";
import { sha, type Asset } from "./build.ts";
import { Provider } from "./cloud.ts";
const failed = (phase: PlanError["phase"]) => PlanError.make({ phase });
export const publish = Effect.fn("cloud.publish")(function* (
  receipt: typeof BuildReceipt.Type,
  bytes: Buffer,
  files: readonly Asset[],
  json: boolean,
  stop: Effect.Effect<void>,
) {
  if (sha(bytes) !== receipt.build.moduleDigest) return yield* failed("store");
  const session = yield* (yield* Provider).connect;
  const stopped = yield* Effect.forkScoped(stop, { startImmediately: true });
  yield* Console.error("Temporary public Worker · " + session.target.worker);
  const serve = Effect.gen(function* () {
    yield* session.enable;
    yield* session.verify(files);
    const line = yield* Schema.encodeEffect(
      Schema.fromJsonString(CloudReceipt),
    )({
      ...receipt,
      ...session.target,
      nextAction: "review-outcome",
    }).pipe(Effect.mapError(() => failed("output")));
    yield* Console.log(
      json
        ? line
        : [
            receipt.proposal.changeId + " · " + session.target.url,
            "Revision " + receipt.head,
            "Worker SHA-256 " + receipt.build.moduleDigest,
            "Ctrl+C removes this public preview.",
          ].join("\n"),
    );
    return yield* Effect.never;
  });
  // Wait for the upload to settle before looking up ownership, even on interruption.
  return yield* Effect.uninterruptibleMask((restore) =>
    Effect.gen(function* () {
      const active = stopped.pipe(Fiber.join, Effect.raceFirst(serve), restore);
      const result = yield* Effect.exit(
        session.upload(bytes).pipe(Effect.andThen(active)),
      );
      yield* session.remove.pipe(
        Effect.tapError(() =>
          Console.error(
            "Check Worker " + session.target.worker + " before manual removal.",
          ),
        ),
      );
      return yield* result;
    }),
  );
});
