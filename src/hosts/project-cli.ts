import {
  Clock,
  Console,
  Duration,
  Effect,
  Scheduler,
  Schema,
  type Scope,
} from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { gatewayControl } from "./cloud.ts";
import { refuseOperator, type RecoveryWindow } from "./environment-clock.ts";
import {
  HeldGateway,
  recoveryReader,
  recoveryRefusal,
} from "./environment-contract.ts";
import {
  beforeDispatch,
  releaseUnread,
  PipelineRequest,
  pipelineMarker,
  PipelineHandoff,
} from "./gateway-input.ts";
import { measureSite } from "./measure-site.ts";
import { readAgreement } from "./preview.ts";
import {
  exportPreferences,
  readPreferences,
  planPreferences,
} from "./project-config-file.ts";
import { ProjectConfig, ConfigPlan } from "./project-config.ts";
import { operations, ProjectCall } from "./project-operations.ts";
import { Origin } from "./release-origin.ts";

type Operation = (typeof operations)[number];
export function projectRecovery(
  name: string | undefined,
  phase: PlanError["phase"],
) {
  if (
    phase !== "release" &&
    phase !== "conflict" &&
    !(name === "pipeline" && phase === "access")
  )
    return;
  switch (name ?? "") {
    case "config":
      return "Cannot confirm the settings. Run laranja config get and check the project. For YAML, run laranja config export again. Review a fresh plan before applying.";
    case "observation":
      return "Cannot confirm the measurement. Run laranja observation get and check the target before probing again.";
    case "outcome":
      return "Outcome evidence unconfirmed. Run laranja outcome get with the exact release pin and review the evidence before retrying.";
    case "pipeline":
      return "Cannot read test history. Use the in-process operator host. Check the signed session, selected preview and history permission before retrying.";
    case "environment":
      return "Release state unconfirmed. Run laranja environment get and check the operation history before retrying.";
    case "events":
      return "Cannot read Change events. Check Access and the Change ID, then resume from the last processed cursor.";
    default:
      return;
  }
}
const invalid = () => PlanError.make({ phase: "arguments" });
const strict = { onExcessProperty: "error" } as const;

export const isProjectCommand = (name: string | undefined) =>
  operations.some((op) => op.cli.words[0] === name);
export const prepareProjectCommand = Effect.fn("cli.prepareProject")(function* (
  args: readonly string[],
) {
  const values = args.at(-1) === "--json" ? args.slice(0, -1) : args;
  const probe =
    values.length === 2 && values[0] === "observation" && values[1] === "probe";
  const operation = operations.find(({ name, cli: { words, file } }) =>
    probe
      ? name === "get_observation"
      : values.length === words.length + (file ? 1 : 0) &&
        words.every((word, index) => word === values[index]),
  );
  if (!operation) return yield* invalid();
  const file = values.at(-1);
  if (!file || file.startsWith("--")) return yield* invalid();
  const raw = operation.cli.file
    ? (yield* readAgreement(file).pipe(Effect.mapError(invalid))).source
    : "{}";
  if (operation.name === "plan_project_config" && /\.ya?ml$/i.test(file)) {
    const preferences = yield* readPreferences(raw);
    const { expected, guidance, warningHours } = preferences;
    return {
      operation,
      input: { expected, guidance, warningHours },
      probe,
      preferences,
    };
  }
  const input = yield* Schema.decodeEffect(
    Schema.fromJsonString(operation.input),
  )(raw, strict).pipe(Effect.mapError(invalid));
  return { operation, input, probe };
});

const invoke = Effect.fn("cli.projectRequest")(function* <
  O extends Schema.Decoder<unknown>,
>(name: Operation["name"], output: O, input: unknown) {
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(ProjectCall))({
    name,
    arguments: input,
  }).pipe(Effect.mapError(invalid));
  return yield* gatewayControl("/p/project", output, body);
});

const write = Effect.fn("cli.projectOutput")(function* (result: unknown) {
  const output = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(result).pipe(Effect.mapError(() => PlanError.make({ phase: "output" })));
  return yield* Console.log(output);
});

export const PipelineDeadline = Schema.BigInt.check(
  Schema.isGreaterThanBigInt(0n),
).pipe(Schema.brand("PipelineDeadline"));

type Operator = {
  readonly pipeline: {
    readonly deadline: typeof PipelineDeadline.Type;
    readonly identity: () => {
      readonly origin: string;
      readonly assertion: string;
      readonly signal?: AbortSignal;
    };
    readonly post: (request: Request) => Effect.Effect<Response>;
  };
};
const readPipeline = Effect.fnUntraced(function* (
  operator: Operator | undefined,
  operation: Extract<Operation, { name: "get_pipeline" }>,
  input: unknown,
) {
  // No HTTP configuration or credentials here. The operator owns the
  // fixed local gateway, signed identity and fence for the entire call.
  const denied = () => PlanError.make({ phase: "access" });
  if (typeof operator?.pipeline?.post !== "function") return yield* denied();
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(ProjectCall))({
    name: operation.name,
    arguments: input,
  }).pipe(Effect.mapError(invalid));
  const clock = yield* Clock.Clock;
  const deadline = operator.pipeline.deadline;
  if (!Schema.is(PipelineDeadline)(deadline)) return yield* denied();
  const started = yield* Effect.try({
    try: () => clock.monotonicTimeNanosUnsafe(),
    catch: denied,
  });
  if (typeof started !== "bigint") return yield* denied();
  if (deadline <= started) return yield* denied();
  let captured:
    | { readonly response: Response; readonly current: () => boolean }
    | undefined;
  let dispatched = started;
  const inTime = () => {
    const now = clock.monotonicTimeNanosUnsafe();
    if (typeof now !== "bigint" || now < dispatched || now >= deadline)
      return false;
    dispatched = now;
    return true;
  };
  const reply = yield* Effect.suspend(() => {
    if (!inTime()) return Effect.fail(denied());
    // Start the timer before calling the operator. Construction is
    // synchronous and cannot be interrupted. Check again before execution.
    const expiry = Effect.suspend(() => {
      // The timer fiber may start later than the initial admission check.
      if (!inTime()) return Effect.fail(denied());
      return clock.sleep(Duration.nanos(deadline - dispatched));
    }).pipe(Effect.andThen(Effect.fail(denied())));
    const request = Effect.acquireUseRelease(
      Effect.suspend(() => {
        if (!inTime()) return Effect.fail(denied());
        const { origin, assertion, signal } = operator.pipeline.identity();
        if (
          !Schema.is(Origin)(origin) ||
          typeof assertion !== "string" ||
          !assertion ||
          assertion.trim() !== assertion ||
          signal?.aborted ||
          !inTime()
        )
          return Effect.fail(denied());
        // Keep the entire query in CLI-owned memory. An operator never
        // supplies a streaming request or controls the operation body.
        return Effect.succeed(
          new PipelineRequest(origin + "/p/project", {
            method: "POST",
            body,
            headers: {
              "Content-Type": "application/json",
              "Content-Length": String(new TextEncoder().encode(body).length),
              "X-Laranja-Command": "1",
              [pipelineMarker]: "1",
              "Cf-Access-Jwt-Assertion": assertion,
            },
            ...(signal && { signal }),
          }),
        );
      }),
      (input) =>
        Effect.suspend(() => {
          if (!inTime()) return Effect.fail(denied());
          const url = input.url;
          const assertion = input.headers.get("Cf-Access-Jwt-Assertion");
          if (
            !assertion ||
            input.method !== "POST" ||
            url !== new URL(url).origin + "/p/project"
          )
            return Effect.fail(denied());
          let accepted = false;
          let refused = false;
          const bound = (candidate: Request) => {
            try {
              refused ||=
                !inTime() ||
                candidate !== input ||
                input.url !== url ||
                input.headers.get(pipelineMarker) !== "1" ||
                input.headers.get("Cf-Access-Jwt-Assertion") !== assertion ||
                input.signal.aborted;
            } catch {
              refused = true;
            }
            return !refused;
          };
          if (!bound(input)) return Effect.fail(denied());
          const post = operator.pipeline.post(input);
          if (!bound(input)) return Effect.fail(denied());
          // Only get_pipeline can dispatch here, so cancellation never interrupts a write.
          // A child inherits services, but cannot take ownership of dispatch.
          const local = Effect.withFiber((owner) =>
            post.pipe(
              Effect.provideService(PipelineHandoff, {
                // A substituted request can tee the original body. Neither
                // cancellation can settle until both readers are released.
                release: (candidate) =>
                  candidate === input
                    ? releaseUnread(input)
                    : Effect.all(
                        [releaseUnread(input), releaseUnread(candidate)],
                        { concurrency: 2, discard: true },
                      ),
                current: () => accepted && bound(input),
                accept(candidate, caller) {
                  refused ||= accepted || caller !== owner;
                  accepted = true;
                  return bound(candidate);
                },
                retain(candidate, response, current) {
                  refused ||= !accepted || captured !== undefined;
                  if (!bound(candidate)) return false;
                  captured = {
                    response,
                    current: () => bound(candidate) && current(),
                  };
                  return true;
                },
              }),
            ),
          );
          return beforeDispatch(input, local).pipe(Effect.mapError(denied));
        }),
      releaseUnread,
    );
    return Effect.raceFirst(expiry, request);
  }).pipe(Effect.catchDefect(() => Effect.fail(denied())));
  if (reply.status !== 200) return yield* denied();
  if (!captured || captured.response !== reply) return yield* denied();
  const { current } = captured;
  const data: unknown = yield* Effect.tryPromise({
    try: () => reply.json(),
    catch: denied,
  });
  const history = yield* Schema.decodeUnknownEffect(operation.output)(
    data,
    strict,
  ).pipe(Effect.mapError(denied));
  const text = yield* Schema.encodeEffect(
    Schema.fromJsonString(operation.output),
  )(history).pipe(Effect.mapError(denied));
  const logger = yield* Console.Console;
  // Keep the final grant sample and the synchronous local write in one
  // scheduler turn. A separate Effect instruction lets the runtime deliver
  // an interruption requested by a getter or grant callback before output.
  const failed = () => PlanError.make({ phase: "output" });
  return yield* Effect.try({
    try: () => logger.log.bind(logger),
    catch: failed,
  }).pipe(
    Effect.flatMap((write) =>
      Effect.try({ try: current, catch: denied }).pipe(
        Effect.flatMap((allowed) =>
          allowed
            ? Effect.try({ try: () => write(text), catch: failed })
            : Effect.fail(denied()),
        ),
      ),
    ),
    Effect.interruptible,
    Effect.provideService(Scheduler.PreventSchedulerYield, true),
  );
});

// Keep held refusals out of the ordinary project retry guidance.
export class HeldReadError extends Schema.TaggedError<HeldReadError>()(
  "HeldReadError",
  {
    phase: PlanError.fields.phase,
    guidance: Schema.Literal(recoveryRefusal),
    notificationFailed: Schema.Boolean,
  },
) {
  override get message() {
    return this.guidance;
  }
}

// Operator-only entry point. The independent session supplies its own
// confirmed view (absent before reconciliation) and synchronous output sink.
const encodeHeld = Schema.encodeEffect(Schema.fromJsonString(HeldGateway));
const conflict = () => PlanError.make({ phase: "conflict" });
export const heldEnvironmentCommand = Effect.fn("cli.readHeld")(
  function* (
    args: readonly string[],
    session: {
      readonly [recoveryReader]: true;
      readonly window: RecoveryWindow;
      readonly expected: typeof HeldGateway.Type | undefined;
      // Private in-process handler, already bound to this session's origin,
      // signed assertion and empty get_environment call. Never read CLI config.
      // Register joins in this scope. On failure before private cleanup,
      // call refuseOperator(session) to close the window then notify the host.
      readonly read: Effect.Effect<unknown, PlanError, Scope.Scope>;
      readonly refuse: () => void;
      readonly current: () => boolean;
      readonly write: (line: string) => undefined;
    },
  ) {
    if (
      session[recoveryReader] !== true ||
      args[0] !== "environment" ||
      args[1] !== "get"
    )
      return yield* invalid();
    const { operation } = yield* prepareProjectCommand(args);
    if (operation.name !== "get_environment") return yield* invalid();
    const { expected, read, window } = session;
    const pin =
      expected &&
      (yield* encodeHeld(expected, strict).pipe(Effect.mapError(conflict)));
    const current = () =>
      window.active() && session.current() === true && window.active();
    if (!(yield* Effect.try({ try: current, catch: conflict })))
      return yield* conflict();
    const refuse = () => refuseOperator(session);
    // Inspect the reply and signal failure before joining the producer.
    const line = yield* Effect.gen(function* () {
      const view = yield* Schema.decodeUnknownEffect(HeldGateway)(
        yield* Effect.suspend(() =>
          current() ? read : Effect.fail(conflict()),
        ).pipe(
          Effect.mapError((error) => PlanError.make({ phase: error.phase })),
        ),
        strict,
      ).pipe(Effect.mapError(() => PlanError.make({ phase: "release" })));
      const encoded = yield* encodeHeld(view).pipe(Effect.mapError(conflict));
      if (encoded !== pin) return yield* conflict();
      return encoded;
    }).pipe(
      window.timeout(refuse),
      Effect.mapError((error) =>
        error._tag === "TimeoutError" ? conflict() : error,
      ),
    );
    // No yield between the final check and delivery.
    let writing = false;
    const delivered = yield* Effect.try({
      try: () => {
        const write = session.write.bind(session);
        if (!current()) return false;
        writing = true;
        write(line);
        return true;
      },
      catch: () => (writing ? PlanError.make({ phase: "output" }) : conflict()),
    });
    if (!delivered) return yield* conflict();
  },
  (effect, _args, session) =>
    effect.pipe(
      Effect.onError(() => Effect.sync(() => refuseOperator(session))),
      // Never pass private transport, decoder or session defects to a runner.
      Effect.catchDefect(() => Effect.fail(conflict())),
      Effect.mapError(({ phase }) =>
        HeldReadError.make({
          phase,
          guidance: recoveryRefusal,
          notificationFailed: session.window.notificationFailed,
        }),
      ),
    ),
);

export const projectCommand = Effect.fn("cli.project")(function* (
  args: readonly string[],
  operator?: Operator,
) {
  const get = invoke("get_project_config", ProjectConfig, {});
  if (args.length === 2 && args[0] === "config" && args[1] === "export")
    return yield* Console.log(yield* exportPreferences(yield* get));
  const { operation, input, probe, preferences } =
    yield* prepareProjectCommand(args);
  if (operation.name === "get_pipeline") {
    return yield* readPipeline(operator, operation, input);
  }
  if (preferences) {
    const plan = yield* planPreferences(preferences, get, (edit) =>
      invoke("plan_project_config", ConfigPlan, edit),
    );
    return yield* write(plan);
  }
  if (probe && operation.name === "get_observation") {
    const state = yield* invoke(operation.name, operation.output, input);
    if (!state.canReport || !state.current)
      return yield* PlanError.make({ phase: "access" });
    const report = operations.find((op) => op.name === "report_observation");
    if (!report) return yield* invalid();
    return yield* write(
      yield* invoke(report.name, report.output, yield* measureSite(state)),
    );
  }
  return yield* write(yield* invoke(operation.name, operation.output, input));
});
