import { Console, Context, Effect, Ref, Schedule, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";

export const CandidateSubdomainDisabled = Schema.Struct({
  success: Schema.Literal(true),
  result: Schema.Struct({
    enabled: Schema.Literal(false),
    previews_enabled: Schema.Literal(false),
  }),
});
export const CandidateViewer = Schema.Struct({
  principal: Schema.String,
  read: Schema.Literal(true),
  publish: Schema.Literal(false),
});
export const anonymousProbes = [
  ["/", "anonymous-root"],
  ["/p/", "anonymous-dashboard"],
  ["/p/identity", "anonymous-identity"],
  ["/_release", "anonymous-release"],
] as const;

type Checkpoint =
  | (typeof anonymousProbes)[number][1]
  | "provider-subdomain"
  | "provider-module"
  | "authenticated-identity"
  | "authenticated-dashboard"
  | "authenticated-release-denial";

export class CandidateCheckpoint extends Context.Service<
  CandidateCheckpoint,
  (stage: Checkpoint) => Effect.Effect<void>
>()("laranja/hosts/CandidateCheckpoint") {}

export const withCandidateCheck = Effect.fnUntraced(function* <E>(
  check: Effect.Effect<void, E, CandidateCheckpoint>,
) {
  const stage = yield* Ref.make<Checkpoint>("provider-subdomain");
  return yield* Ref.set(stage, "provider-subdomain").pipe(
    Effect.andThen(check),
    Effect.provideService(CandidateCheckpoint, (checkpoint) =>
      Ref.set(stage, checkpoint),
    ),
    Effect.timeout("25 seconds"),
    // New hostnames can return errors while the edge configuration propagates.
    Effect.retry({
      while: (e) => !Schema.is(PlanError)(e) || e.phase !== "privacy",
      times: 12,
      schedule: Schedule.spaced("8 seconds"),
    }),
    Effect.timeout("2 minutes"),
    Effect.mapError((e) =>
      Schema.is(PlanError)(e) && e.phase === "privacy"
        ? e
        : PlanError.make({ phase: "verify" }),
    ),
    Effect.tapError(() =>
      Ref.get(stage).pipe(
        Effect.flatMap((checkpoint) =>
          Console.error("Candidate verification failed at " + checkpoint + "."),
        ),
      ),
    ),
  );
});
