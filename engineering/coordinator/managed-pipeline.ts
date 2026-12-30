import type { DatabaseSync } from "node:sqlite";

import { Clock, Effect, Exit, Option, Scheduler, Schema } from "effect";

import {
  Policy,
  type Principal,
  type verifier,
} from "../../src/hosts/access.ts";
import { releaseUnread } from "../../src/hosts/gateway-input.ts";
import {
  compatibleExecution,
  ManagedTestSetup,
} from "../../src/hosts/managed-results.ts";
import {
  ManagedTestHistory,
  readManagedTestHistory,
} from "../../src/hosts/managed-runs.ts";
import { Origin } from "../../src/hosts/release-origin.ts";
import {
  CandidatePin,
  ChangeScope,
  ManagedChoices,
  validRegistration,
  managedSelection,
  PlanError,
} from "../../src/preview-plan/index.ts";
import { recoveryClock } from "./hold-clock.ts";
import { renderPipeline } from "./pipeline-page.ts";

const { installationId, serviceId } = ManagedTestSetup.fields;
const Destination = Schema.Struct({
  origin: Origin,
  installationId,
  serviceId,
  environment: Schema.Literal("preview"),
  pin: CandidatePin,
});
const ApprovedChoices = Schema.Struct({
  destination: Destination,
  choices: ManagedChoices,
});
export const PipelineBinding = Schema.Struct({
  policy: Policy,
  destination: Destination,
  setup: ManagedTestSetup,
  approvedChoices: Schema.optionalKey(ApprovedChoices),
});

type HistoryReader = Parameters<typeof readManagedTestHistory>[1];
interface PipelineHost {
  // Trusted private installation. Never resolve a destination, source or
  // supervisor from request data. The operator fences the binding throughout.
  readonly current: () => unknown;
  // Nested readers must still satisfy the outer verification window
  // after all local clock samples, including those taken by grant checks.
  readonly sessionCurrent?: () => boolean;
  // Supply the tracked verifier so key lookup shares the sampled request clock.
  readonly verify: ReturnType<typeof verifier>;
  readonly permitted: (
    actor: typeof Principal.Type,
    destination: typeof Destination.Type,
  ) => boolean;
  // Independent of any journal lookup. Covers existence and absence across
  // all origins and attempts with matching inputs for this candidate.
  readonly canDiscloseHistory: (
    actor: typeof Principal.Type,
    destination: typeof Destination.Type,
  ) => boolean;
  readonly reader: (actor: typeof Principal.Type) => Omit<
    HistoryReader,
    "current"
  > & {
    // Permission only. Never fetch runner evidence during response delivery.
    readonly canDiscloseAttempt: HistoryReader["eligible"];
    // Proof of a timeout does not confer permission to reveal its details.
    readonly canDiscloseTimeout?: HistoryReader["verifiedTimeout"];
  };
}

export function sessionPermits(host: PipelineHost) {
  return host.sessionCurrent === undefined || host.sessionCurrent() === true;
}

const strict = { onExcessProperty: "error" } as const;
const binding = Schema.decodeUnknownOption(PipelineBinding, strict);
const sameBinding = Schema.toEquivalence(PipelineBinding);
const sameApproval = Schema.toEquivalence(Schema.UndefinedOr(ApprovedChoices));
const samePin = Schema.toEquivalence(CandidatePin);
const sameScope = Schema.toEquivalence(ChangeScope);
export function consistentPipeline({
  setup,
  destination,
  policy,
  approvedChoices,
}: typeof PipelineBinding.Type) {
  // A recipe can stay valid across a proposal change. Its operator approval
  // belongs to the exact selection captured when the choices were made.
  const expected = setup.choices && { destination, choices: setup.choices };
  if (!sameApproval(approvedChoices, expected)) return false;

  const recipe = managedSelection(
    setup.discovery,
    setup.catalog,
    setup.choices,
  );
  return (
    validRegistration(setup.registration) &&
    setup.registration.pin.source !== undefined &&
    setup.discovery.base === destination.pin.base &&
    setup.discovery.head === destination.pin.revision &&
    setup.catalog.head === destination.pin.revision &&
    setup.catalog.root === destination.pin.root &&
    recipe !== undefined &&
    compatibleExecution(recipe, setup.execution) &&
    setup.installationId === destination.installationId &&
    setup.serviceId === destination.serviceId &&
    samePin(setup.registration.pin, destination.pin) &&
    policy.changeScope !== undefined &&
    sameScope(policy.changeScope, destination.pin.scope)
  );
}

const denied = () => PlanError.make({ phase: "grant" });
const unavailable = () => PlanError.make({ phase: "store" });

const attempt = Effect.fnUntraced(function* (
  db: DatabaseSync,
  reader: ReturnType<PipelineHost["reader"]>,
  setup: typeof ManagedTestSetup.Type,
  current: () => boolean,
  page: boolean,
) {
  const history = yield* readManagedTestHistory(db, {
    ...reader,
    current: Effect.succeed(setup),
    read: (input) =>
      Effect.interruptible(Effect.sync(current)).pipe(
        Effect.flatMap((ok) =>
          ok ? reader.read(input) : Effect.fail(denied()),
        ),
        Effect.provideService(Scheduler.PreventSchedulerYield, true),
      ),
    authorizedHistory: (candidate, key) =>
      current() &&
      reader.authorizedHistory(candidate, key) === true &&
      current(),
  });
  if (page) return yield* renderPipeline(history);
  const bytes = yield* Schema.encodeEffect(
    Schema.fromJsonString(ManagedTestHistory),
  )(history).pipe(Effect.mapError(unavailable));
  return new Response(bytes, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Cross-Origin-Resource-Policy": "same-origin",
    },
  });
});

// One already selected preview service. The query accepts no caller-supplied
// registration, source, lookup key or run ID. It never schedules a job.
const readAttempt = Effect.fn("pipeline.read")(
  function* (db: DatabaseSync, host: PipelineHost, request: Request) {
    const assertion = request.headers.get("Cf-Access-Jwt-Assertion");
    if (!assertion) return yield* denied();
    const snapshot = yield* Effect.try({
      try: () => Option.getOrThrow(binding(host.current())),
      catch: unavailable,
    });
    const { policy, destination, setup } = snapshot;
    const { origin, pin } = destination;
    const page = request.url === origin + "/pipeline/view";
    if (
      request.signal.aborted ||
      request.method !== "GET" ||
      request.body !== null ||
      (!page && request.url !== origin + "/pipeline") ||
      !consistentPipeline(snapshot)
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
        request.headers.get("Cf-Access-Jwt-Assertion") !== assertion ||
        host.permitted(actor.principal, destination) !== true ||
        host.canDiscloseHistory(actor.principal, destination) !== true ||
        !Option.exists(binding(host.current()), (live) =>
          sameBinding(snapshot, live),
        )
      )
        return false;
      const now = verification.clock.currentTimeMillisUnsafe();
      if (
        !verification.validAt(actor.sessionActiveAt, now, now) ||
        request.signal.aborted ||
        !sessionPermits(host)
      )
        return false;
      const after = verification.clock.currentTimeMillisUnsafe();
      return (
        verification.validAt(actor.sessionActiveAt, after, after) &&
        !request.signal.aborted &&
        request.headers.get("Cf-Access-Jwt-Assertion") === assertion
      );
    };
    if (!current()) return yield* denied();
    // Hold both data and history-dependent errors until the cancellation
    // listener has been released and the same grant is checked again.
    // A read selects one key, one attempt and at most one timeout. Recheck
    // their grants after rendering and cleanup. All failed lookups are withheld.
    let originAllowed = () => true;
    let attemptAllowed: (() => boolean) | undefined;
    let timeoutAllowed = () => true;
    const proofAllowed = () =>
      current() &&
      originAllowed() &&
      (!attemptAllowed || attemptAllowed()) &&
      timeoutAllowed() &&
      originAllowed() &&
      current();
    const open = Effect.interruptible(Effect.sync(current)).pipe(
      Effect.map((granted) =>
        granted ? host.reader(actor.principal) : undefined,
      ),
      Effect.provideService(Scheduler.PreventSchedulerYield, true),
    );
    const outcome = yield* open.pipe(
      Effect.flatMap((reader) => {
        if (!reader) return Effect.fail(denied());
        return attempt(
          db,
          {
            read: (input) => reader.read(input),
            confirmedHistory: (...args) => reader.confirmedHistory(...args),
            ...(reader.verifiedReport && {
              verifiedReport: reader.verifiedReport.bind(reader),
            }),
            ...(reader.verifiedJUnit && {
              verifiedJUnit: reader.verifiedJUnit.bind(reader),
            }),
            ...(reader.verifiedTRX && {
              verifiedTRX: reader.verifiedTRX.bind(reader),
            }),
            canDiscloseTimeout(candidate, timeout) {
              timeoutAllowed = () =>
                reader.canDiscloseTimeout?.(candidate, timeout) === true;
              return current() && timeoutAllowed() && current();
            },
            verifiedTimeout: (candidate, timeout) =>
              reader.verifiedTimeout?.(candidate, timeout) === true,
            canDiscloseAttempt(candidate, entry) {
              attemptAllowed = () =>
                reader.canDiscloseAttempt(candidate, entry) === true;
              return attemptAllowed();
            },
            eligible: (candidate, entry) => reader.eligible(candidate, entry),
            authorizedHistory(candidate, key) {
              originAllowed = () =>
                reader.authorizedHistory(candidate, key) === true;
              if (!attemptAllowed) return originAllowed();
              return (
                originAllowed() &&
                timeoutAllowed() &&
                attemptAllowed() &&
                originAllowed()
              );
            },
          },
          setup,
          current,
          page,
        );
      }),
      Effect.exit,
    );
    return {
      outcome,
      current: proofAllowed,
    };
  },
  Effect.catchDefect(() => Effect.fail(denied())),
);

// A cancelled reader must release its own pending verifier or source work.
// Keep the final synchronous check too, including for non-yielding lookups.
function deliverPipeline<A>(
  project: (response: Response, current: () => boolean) => A,
  db: DatabaseSync,
  host: PipelineHost,
  request: Request,
) {
  const { signal } = request;
  const cancelled = Effect.callback<never, PlanError>((resume) => {
    const stop = () => resume(Effect.fail(denied()));
    if (signal.aborted) return stop();
    signal.addEventListener("abort", stop, { once: true });
    return Effect.sync(() => signal.removeEventListener("abort", stop));
  });
  return Effect.raceFirst(cancelled, readAttempt(db, host, request)).pipe(
    Effect.ensuring(releaseUnread(request)),
    Effect.flatMap(({ outcome, current }) => {
      // Effect 4.2.1 sync hands off to the next continuation after checking
      // deferred interruption. Even restoring a local scheduler service
      // between the grant and the consumer can yield. Map every failed
      // synchronous guard back to a grant refusal at this boundary.
      if (Exit.isSuccess(outcome))
        return Effect.interruptible(
          Effect.sync(() => {
            if (!current()) throw denied();
            return project(outcome.value, current);
          }),
        );
      // A failure instruction can yield before its handler receives it.
      // Keep every unsuccessful history lookup indistinguishable from a
      // refusal, even if the session expires while the handler is queued.
      return Effect.fail(denied());
    }),
    Effect.catchDefect(() => Effect.fail(denied())),
  );
}

export function checkedPipeline(
  db: DatabaseSync,
  host: PipelineHost,
  request: Request,
) {
  return deliverPipeline(
    (response, current) => ({ response, current }),
    db,
    host,
    request,
  );
}

export function readPipeline(...args: Parameters<typeof checkedPipeline>) {
  return deliverPipeline((response) => response, ...args);
}
