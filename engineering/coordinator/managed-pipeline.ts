import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Option, Schema } from "effect";

import {
  Policy,
  type Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { ManagedTestSetup } from "../../src/hosts/managed-results.ts";
import {
  ManagedTestHistory,
  readManagedTestHistory,
} from "../../src/hosts/managed-runs.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import {
  CandidatePin,
  ChangeScope,
  PlanError,
} from "../../src/preview-plan/index.ts";
import { recoveryClock } from "./hold-clock.ts";

const { installationId, serviceId } = ManagedTestSetup.fields;
const Destination = Schema.Struct({
  origin: Origin,
  installationId,
  serviceId,
  environment: Schema.Literal("preview"),
  pin: CandidatePin,
});
export const PipelineBinding = Schema.Struct({
  policy: Policy,
  destination: Destination,
  setup: ManagedTestSetup,
});

type HistoryReader = Parameters<typeof readManagedTestHistory>[1];
interface PipelineHost {
  // Trusted private installation. Never resolve a destination, source or
  // supervisor from request data. The operator fences the binding throughout.
  readonly current: () => unknown;
  readonly verify: ReturnType<typeof verifier>;
  readonly permitted: (
    actor: typeof Principal.Type,
    destination: typeof Destination.Type,
  ) => boolean;
  readonly reader: (
    actor: typeof Principal.Type,
  ) => Omit<HistoryReader, "current">;
}

const strict = { onExcessProperty: "error" } as const;
const binding = Schema.decodeUnknownOption(PipelineBinding, strict);
const sameBinding = Schema.toEquivalence(PipelineBinding);
const samePin = Schema.toEquivalence(CandidatePin);
const sameScope = Schema.toEquivalence(ChangeScope);
const denied = () => PlanError.make({ phase: "grant" });
const unavailable = () => PlanError.make({ phase: "store" });

// One already selected preview service. The query accepts no caller-supplied
// registration, source, lookup key or run ID. It never schedules a job.
export const readPipeline = Effect.fn("pipeline.read")(
  function* (db: DatabaseSync, host: PipelineHost, request: Request) {
    const snapshot = yield* Effect.try({
      try: () => Option.getOrThrow(binding(host.current())),
      catch: unavailable,
    });
    const { policy, destination, setup } = snapshot;
    const { origin, pin } = destination;
    if (
      request.signal.aborted ||
      request.method !== "GET" ||
      request.body !== null ||
      request.url !== origin + "/pipeline" ||
      setup.installationId !== destination.installationId ||
      setup.serviceId !== destination.serviceId ||
      !samePin(setup.registration.pin, pin) ||
      !policy.changeScope ||
      !sameScope(policy.changeScope, pin.scope)
    )
      return yield* denied();

    const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(
      policy,
    ).pipe(Effect.mapError(unavailable));
    const verification = recoveryClock(yield* Clock.Clock, 0);
    yield* verification.clock.currentTimeMillis;
    const actor = yield* host
      .verify(raw, request)
      .pipe(
        Effect.provideService(Clock.Clock, verification.clock),
        Effect.mapError(denied),
      );
    if (
      !actor.allowed("read") ||
      actor.requestOrigin !== origin ||
      actor.issuer !== policy.issuer ||
      actor.audience !== policy.audience ||
      !actor.changeScope ||
      !sameScope(actor.changeScope, pin.scope)
    )
      return yield* denied();

    const current = () => {
      if (
        request.signal.aborted ||
        host.permitted(actor.principal, destination) !== true ||
        !Option.exists(binding(host.current()), (live) =>
          sameBinding(snapshot, live),
        )
      )
        return false;
      const now = verification.clock.currentTimeMillisUnsafe();
      return (
        !request.signal.aborted &&
        verification.validAt(actor.sessionActiveAt, now, now)
      );
    };
    if (!current()) return yield* denied();
    const reader = host.reader(actor.principal);
    const history = yield* readManagedTestHistory(db, {
      ...reader,
      current: Effect.succeed(setup),
      read: (input) =>
        Effect.suspend(() =>
          current() ? reader.read(input) : Effect.fail(denied()),
        ),
      authorizedHistory: (candidate, key) =>
        current() &&
        reader.authorizedHistory(candidate, key) === true &&
        current(),
    }).pipe(
      Effect.mapError((error) =>
        error.phase === "grant" || !current() ? denied() : unavailable(),
      ),
    );
    const bytes = yield* Schema.encodeEffect(
      Schema.fromJsonString(ManagedTestHistory),
    )(history).pipe(Effect.mapError(unavailable));
    if (!current()) return yield* denied();
    return new Response(bytes, {
      headers: {
        "Content-Type": "application/json",
        "Cache-Control": "no-store",
        "X-Content-Type-Options": "nosniff",
        "Cross-Origin-Resource-Policy": "same-origin",
      },
    });
  },
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
