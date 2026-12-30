import {
  Clock,
  Context,
  Effect,
  Option,
  Pull,
  Queue,
  Schema,
  Scope,
  Stream,
} from "effect";

import { PlanError } from "../preview-plan/index.ts";
import type { verifier } from "./access.ts";
import {
  type RecoveryWindow,
  refuseOperator,
  operatorGuard,
  operatorScope,
  operatorWindow,
} from "./environment-clock.ts";
import {
  EnvironmentRead,
  HeldGateway,
  recoveryRefusal,
} from "./environment-contract.ts";
import { phasePage, PhasePage } from "./environment-events.ts";
import {
  id,
  Message,
  Empty,
  RequestBody,
  parseRecoveryFrame,
  version,
} from "./environment-protocol.ts";
import { releaseUnread, chunkBytes, copyChunk } from "./gateway-input.ts";
import { operations, environmentTool } from "./project-operations.ts";
const strict = { onExcessProperty: "error" } as const;
const json = Schema.fromJsonString(Schema.Unknown);
const encode = Schema.encodeOption(json);
const failed = () => PlanError.make({ phase: "evidence" });
const ResponseBody = Schema.Union([
  Schema.Struct({ jsonrpc: Schema.Literal("2.0"), id, result: Schema.Unknown }),
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id,
    error: Schema.Struct({
      code: Schema.Int,
      message: Schema.String,
      data: Schema.optionalKey(Schema.Unknown),
    }),
  }),
]);
const Server = Schema.Struct({
  protocolVersion: Schema.Literal(version),
  capabilities: Schema.Struct({ tools: Empty }),
  serverInfo: Schema.Struct({
    name: Schema.Literal("laranja"),
    version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  }),
});
const ToolName = Schema.Struct({ name: Schema.NonEmptyString });
const List = Schema.Struct({
  tools: Schema.Array(Schema.Unknown),
});
const Structured = Schema.Struct({
  content: Schema.Tuple([
    Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
  ]),
  structuredContent: Schema.Unknown,
});
type Actor = Effect.Success<ReturnType<ReturnType<typeof verifier>>>;
type Id = typeof id.Type;
type Command = typeof RequestBody.Type;

// One signed actor and one fixed gateway per process. The operator owns the
// credential, checks for changes to this binding and supplies a synchronous
// output sink. No caller-supplied URL, header, policy or actor crosses stdio.
export class EnvironmentStdio extends Context.Service<
  EnvironmentStdio,
  {
    // Supplied by the independent operator, never learned through discovery.
    // Keep the original confirmation window even when starting a new session.
    readonly recovery?: {
      readonly expected: typeof HeldGateway.Type;
      readonly window: RecoveryWindow;
      // Notify the host after closing this shared window.
      readonly refuse: () => void;
    };
    // Register the input join in the consumer scope. On failure before
    // private cleanup, all recovery producers must call refuseOperator(recovery)
    // to close the shared window first and then notify the host.
    readonly input: Stream.Stream<Uint8Array, PlanError>;
    readonly actor: Pick<
      Actor,
      | "sessionActiveAt"
      | "allowed"
      | "changeScope"
      | "issuer"
      | "audience"
      | "requestOrigin"
      | "principal"
    >;
    // Fence the synchronous local binding and grant check through write.
    // Recovery also requires the original dispatch and approval deadlines
    // and 30-second confirmation window measured from the owner checkpoint
    // with a suspension-aware clock. JWT activity alone cannot renew them.
    readonly current: () => boolean;
    // Register the producer join in the request scope before returning
    // one response. Until that return, the host owns any open streams.
    // On failure call refuseOperator(recovery) before private cleanup.
    readonly post: (
      body: string,
    ) => Effect.Effect<Response, PlanError, Scope.Scope>;
    // Wait for the local reader to be ready before the final grant check.
    // Register the join in this scope. On failure call
    // refuseOperator(recovery) before private cleanup.
    // Submission transfers a complete frame to that reader synchronously.
    readonly writable: Effect.Effect<void, PlanError, Scope.Scope>;
    readonly write: (frame: Uint8Array) => undefined;
  }
>()("laranja/hosts/EnvironmentStdio") {}
type Host = typeof EnvironmentStdio.Service;
const limit = 256 * 1024;
const decodeBytes = (bytes: Uint8Array) =>
  new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes);
const parseBytes = (bytes: Uint8Array) =>
  Effect.try({ try: () => decodeBytes(bytes), catch: failed });
const jsonResponse = (response: Response) =>
  response.status === 200 &&
  !response.redirected &&
  response.headers.get("content-type")?.split(";")[0] === "application/json";
const readReplyBytes = Effect.fnUntraced(function* (
  input: ReadableStreamDefaultReader<Uint8Array>,
  revoke: () => PlanError,
  recovery: boolean,
) {
  const bytes = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const part = yield* Effect.tryPromise({
      try: () => input.read(),
      catch: revoke,
    });
    if (part.done) break;
    const next = copyChunk(bytes, length, part.value);
    if (typeof next !== "number")
      return yield* recovery || next === "invalid" ? revoke() : failed();
    length = next;
  }
  return bytes.subarray(0, length);
});
const gatewayReply = Effect.fnUntraced(function* (
  host: Host,
  request: string,
  requestId: Id,
  stop: () => void,
  active: () => boolean,
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const revoke = () => {
    stop();
    return failed();
  };
  // Scope finalizers run in reverse order. Release even an unread body
  // before joining the producer, which may itself be waiting for cancel.
  const response = yield* Effect.acquireRelease(
    Effect.suspend(() => {
      const post = host.post.bind(host);
      return host.recovery && !active() ? Effect.fail(failed()) : post(request);
    }),
    (reply) => {
      if (reply.status === 401 || reply.status === 403) stop();
      if (!reader && host.recovery) return releaseUnread(reply);
      const source = reader ?? reply.body;
      if (!source) return Effect.void;
      return Effect.tryPromise({
        try: () => source.cancel().finally(() => reader?.releaseLock()),
        catch: revoke,
      }).pipe(Effect.ignore);
    },
    { interruptible: true },
  );
  if (!jsonResponse(response) || !response.body) return yield* failed();
  if (host.recovery && (response.bodyUsed || response.body.locked))
    return yield* revoke();
  const stream = response.body;
  const input = yield* Effect.try({
    try: () => {
      reader = stream.getReader();
      return reader;
    },
    catch: revoke,
  });
  const bytes = yield* readReplyBytes(input, revoke, !!host.recovery);
  const raw = parseRecoveryFrame(yield* parseBytes(bytes));
  if (Option.isNone(raw)) return yield* failed();
  const reply = yield* Schema.decodeUnknownEffect(ResponseBody)(
    raw.value,
    strict,
  );
  if (reply.id !== requestId) return yield* failed();
  if ("result" in reply) return reply;
  // Cleanup can outlive the deadline and replace this reply with a timeout.
  // Forward only the code for local error handling.
  const { code } = reply.error;
  if (host.recovery || code === -32003) stop();
  return { error: { code } };
});

function sameScope(
  scope: Host["actor"]["changeScope"],
  view: typeof EnvironmentRead.Type,
) {
  return (
    scope &&
    view.scope ===
      [scope.organizationId, scope.projectId, "production"].join("/") &&
    ("writes" in view ||
      !view.platform ||
      view.platform.target.scope === view.scope)
  );
}

const readable = (op: (typeof operations)[number]) =>
  (op.name === "get_environment" || op.name === "get_environment_events") &&
  op.tool.annotations.readOnlyHint;

const listTools = Effect.fnUntraced(function* (
  value: unknown,
  actor: Host["actor"],
  recovery: boolean,
) {
  const { tools } = yield* Schema.decodeUnknownEffect(List)(value, strict);
  if (recovery && tools.length !== 1) return yield* failed();
  const names = new Set<string>();
  for (const raw of tools) {
    const { name } = yield* Schema.decodeUnknownEffect(ToolName)(raw);
    if (names.has(name) || (recovery && name !== "get_environment"))
      return yield* failed();
    names.add(name);
    const local = operations.find((op) => readable(op) && op.name === name);
    if (
      local &&
      (yield* Schema.encodeEffect(json)(raw)) !==
        (yield* Schema.encodeEffect(json)(
          environmentTool(local.tool, recovery),
        ))
    )
      return yield* failed();
  }
  return {
    tools: operations
      .filter(
        (op) =>
          readable(op) &&
          (!recovery || op.name === "get_environment") &&
          names.has(op.name) &&
          actor.allowed("status"),
      )
      .map((op) => environmentTool(op.tool, recovery)),
  };
});

const projectResult = Effect.fnUntraced(function* (
  command: Command,
  value: unknown,
  actor: Host["actor"],
  pin: string | undefined,
) {
  const recovery = pin !== undefined;
  switch (command.method) {
    case "initialize":
      return yield* Schema.decodeUnknownEffect(Server)(value, strict);
    case "ping":
      return yield* Schema.decodeUnknownEffect(Empty)(value, strict);
    case "tools/list":
      return yield* listTools(value, actor, recovery);
    case "tools/call": {
      const { content, structuredContent } = yield* Schema.decodeUnknownEffect(
        Structured,
      )(value, strict);
      const data =
        command.params.name === "get_environment"
          ? yield* Schema.decodeUnknownEffect(EnvironmentRead)(
              structuredContent,
              strict,
            )
          : yield* Schema.decodeUnknownEffect(PhasePage)(
              structuredContent,
              strict,
            );
      const view = "snapshot" in data ? data.snapshot : data;
      if (
        recovery !== "writes" in view ||
        !sameScope(actor.changeScope, view) ||
        ("snapshot" in data &&
          (command.params.name !== "get_environment_events" ||
            !Schema.toEquivalence(PhasePage)(
              data,
              yield* phasePage(actor, data.snapshot, command.params.arguments),
            )))
      )
        return yield* failed();
      const text = yield* Schema.encodeEffect(json)(data);
      if (text !== content[0].text || (recovery && text !== pin))
        return yield* failed();
      return { content: [{ type: "text", text }], structuredContent: data };
    }
  }
});

const error = (code: number, message: string) => ({ error: { code, message } });
const unavailable = error(-32603, "Environment unavailable");
const denied = error(-32003, "Access denied");
const invalid = error(-32600, "Invalid request");
const exchange = Effect.fnUntraced(function* (
  host: Host,
  requestId: Id,
  command: Command,
  { revoke, active }: { revoke: () => void; active: () => boolean },
  pin: string | undefined,
) {
  if (
    command.method === "tools/call" &&
    ((pin !== undefined && command.params.name !== "get_environment") ||
      !host.actor.allowed("status") ||
      !operations.some((op) => op.name === command.params.name && readable(op)))
  ) {
    revoke();
    return denied;
  }
  // Do not forward client metadata or any part of the unparsed frame.
  const body = yield* Schema.encodeEffect(json)({
    jsonrpc: "2.0",
    id: requestId,
    method: command.method,
    ...(command.method === "tools/call" && { params: command.params }),
    ...(host.recovery &&
      command.method === "initialize" && {
        params: {
          protocolVersion: version,
          capabilities: {},
          clientInfo: { name: "laranja-stdio", version: "0.1.0" },
        },
      }),
  });
  // Check the full reply inside the producer scope. A stalled producer
  // join must not delay refusal of a mismatched recovery record.
  const reply = yield* gatewayReply(host, body, requestId, revoke, active);
  if ("error" in reply) {
    switch (reply.error.code) {
      case -32003:
        return denied;
      case -32004:
        return error(-32004, "Environment unavailable");
      case -32009:
        return error(-32009, "Environment conflict. Pause and recheck state.");
      default:
        return unavailable;
    }
  }
  return {
    result: yield* projectResult(command, reply.result, host.actor, pin),
  };
});

function line(requestId: Id | null, body: object) {
  const serialized = encode({
    jsonrpc: "2.0",
    id: requestId,
    ...body,
  });
  if (Option.isNone(serialized)) return;
  const bytes = new TextEncoder().encode(serialized.value + "\n");
  return bytes.length <= limit ? bytes : undefined;
}

const decodeFrame = Option.liftThrowable(decodeBytes);
function parseFrame(bytes: Uint8Array) {
  const raw = Option.flatMap(decodeFrame(bytes), parseRecoveryFrame);
  if (Option.isNone(raw)) return error(-32700, "Parse error");
  return Option.getOrElse(
    Schema.decodeUnknownOption(Message, strict)(raw.value),
    () => invalid,
  );
}
type Frame = ReturnType<typeof parseFrame>;
const maxFrames = 128;

const processInput = Effect.fnUntraced(function* (
  input: Host["input"],
  recovery: Host["recovery"],
  revoke: () => void,
  handle: (frame: Frame) => Effect.Effect<unknown, PlanError>,
) {
  const pull = yield* Stream.toPull(input);
  // Only recovery reads ahead. Reserve space for every frame plus EOF so
  // output backpressure cannot delay refusal of a bad frame or cancellation.
  const queue = recovery
    ? yield* Queue.make<Frame | null>({ capacity: maxFrames + 1 })
    : undefined;
  const bytes = new Uint8Array(16384);
  let used = 0;
  let frames = 0;
  const enqueue = (input: Frame) => {
    // Recovery reads ahead only as far as the JSON-RPC envelope. Method
    // and structured argument checks stay in the ordered dispatcher.
    const frame =
      "params" in input &&
      (input.params === null || typeof input.params !== "object")
        ? invalid
        : input;
    if ("error" in frame || frame.method === "notifications/cancelled")
      revoke();
    return queue && Queue.offerUnsafe(queue, frame);
  };
  const consume = Effect.fnUntraced(function* (chunks: readonly Uint8Array[]) {
    // No yield between complete recovery frames already in this pull.
    for (const chunk of chunks) {
      const view = chunkBytes(chunk);
      if (typeof view === "string") {
        revoke();
        return yield* failed();
      }
      for (const byte of view) {
        if (used === bytes.length && byte !== 10) return yield* failed();
        if (byte !== 10) {
          bytes[used++] = byte;
          continue;
        }
        if (++frames > maxFrames) return yield* failed();
        const frame = parseFrame(bytes.subarray(0, used));
        used = 0;
        if (!queue) yield* handle(frame);
        else if (!enqueue(frame)) return yield* failed();
      }
    }
  });
  const read = Effect.gen(function* () {
    while (true) {
      const chunks = yield* pull.pipe(
        Pull.catchDone(() => Effect.succeed(null)),
      );
      if (chunks === null) break;
      yield* consume(chunks);
    }
    if (used !== 0 || (queue && !Queue.offerUnsafe(queue, null)))
      return yield* failed();
  });
  if (!queue) return yield* read;
  const dispatch = Effect.gen(function* () {
    while (true) {
      const frame = yield* Queue.take(queue);
      if (frame === null) return;
      yield* handle(frame);
      if (recovery?.window.notificationFailed) return yield* failed();
    }
  });
  const stop = () => Effect.sync(revoke);
  yield* Effect.all(
    [read.pipe(Effect.onError(stop)), dispatch.pipe(Effect.onError(stop))],
    { concurrency: 2, discard: true },
  );
});

const session = Effect.gen(function* () {
  const host = yield* EnvironmentStdio;
  const { recovery } = host;
  const inWindow = recovery
    ? recovery.window.active
    : operatorWindow(yield* Clock.Clock);
  const status = host.actor.allowed("status");
  const pin =
    recovery === undefined
      ? undefined
      : yield* Schema.encodeEffect(Schema.fromJsonString(HeldGateway))(
          recovery.expected,
          strict,
        ).pipe(Effect.mapError(failed));
  let valid = true;
  const revoke = () => {
    if (!valid) return;
    valid = false;
    if (recovery) refuseOperator(recovery);
  };
  // Ordinary reads can recover from typed errors, but a timeout must
  // never mask a defect in the request or in the producer join.
  const stop = () => Effect.sync(revoke);
  const deadline = recovery
    ? recovery.window.timeout(revoke)
    : <A, E, R>(work: Effect.Effect<A, E, R>) =>
        Effect.acquireUseRelease(
          Scope.make(),
          (scope) => Scope.provide(work, scope).pipe(Effect.tapDefect(stop)),
          (scope, exit) => Scope.close(scope, exit).pipe(Effect.onError(stop)),
        ).pipe(Effect.timeout("10 seconds"));
  const inTime = () => inWindow((now) => host.actor.sessionActiveAt(now));
  const active = () => {
    // Check expiry on both sides of the binding check. From a successful
    // current() through write the host holds the local grant fence.
    if (
      valid &&
      (!inTime() ||
        !host.actor.allowed("read") ||
        host.actor.allowed("status") !== status ||
        !host.current() ||
        !inTime())
    )
      revoke();
    return valid;
  };
  const seen = new Set<Id>();
  let phase: "new" | "initializing" | "ready" = "new";
  const refusal = (value: ReturnType<typeof error>) =>
    pin === undefined ? value : error(value.error.code, recoveryRefusal);
  const send = (
    requestId: Id | null,
    value: { result: unknown } | ReturnType<typeof error>,
    check = false,
  ) => {
    // Refuse synchronously before waiting for stdout. Only the local safe
    // error may still be sent after refusal, never a successful reply.
    const rejected = pin !== undefined && "error" in value;
    if (rejected) revoke();
    return host.writable.pipe(
      Effect.onError(stop),
      deadline,
      Effect.mapError(failed),
      Effect.andThen(
        Effect.try({
          try: () => {
            const frame = line(requestId, rejected ? refusal(value) : value);
            const write = host.write.bind(host);
            const ready =
              check && !rejected && !active()
                ? line(requestId, refusal(denied))
                : (frame ?? line(requestId, refusal(unavailable)));
            if (!ready) throw failed();
            if (pin !== undefined && ready !== frame) revoke();
            write(ready);
            return ready === frame;
          },
          catch: failed,
        }),
      ),
    );
  };
  function notify(message: typeof Message.Type) {
    if (
      message.method === "notifications/initialized" &&
      phase === "initializing" &&
      (message.params === undefined || Schema.is(Empty)(message.params))
    )
      phase = "ready";
    else if (pin !== undefined) revoke();
  }
  let discovered = false;
  // At most one private upstream ID is outstanding in the client namespace.
  // If a future frame claims it, move the reservation and echo its own ID.
  let reserved: number | undefined;
  const reserve = () => {
    let candidate = reserved ?? -1;
    while (seen.has(candidate)) candidate--;
    reserved = candidate;
    return candidate;
  };
  const invoke = (requestId: Id, command: Command) =>
    exchange(host, requestId, command, { revoke, active }, pin).pipe(
      deadline,
      Effect.orElseSucceed(() => unavailable),
      Effect.catchDefect(() => {
        revoke();
        return Effect.succeed(unavailable);
      }),
    );
  const dispatch = Effect.fnUntraced(function* (
    requestId: Id,
    command: Command,
  ) {
    if (
      recovery &&
      !discovered &&
      status &&
      command.method === "tools/call" &&
      command.params.name === "get_environment"
    ) {
      // A caller may omit discovery. Verify the pinned read-only profile
      // before allowing even one read through an ordinary gateway.
      const catalogue = yield* invoke(reserve(), { method: "tools/list" });
      if ("error" in catalogue) return yield* send(requestId, catalogue);
      if (!active()) return yield* send(requestId, denied);
      discovered = true;
    }
    const reply = yield* invoke(
      requestId === reserved ? reserve() : requestId,
      command,
    );
    const sent = yield* send(requestId, reply, true);
    if ("result" in reply && sent) {
      if (command.method === "initialize") phase = "initializing";
      if (command.method === "tools/list") discovered = true;
    }
    return sent;
  });
  const handle = Effect.fnUntraced(function* (frame: Frame) {
    if ("error" in frame) return yield* send(null, frame);
    const { id: requestId, method, params } = frame;
    if (requestId === undefined) return notify(frame);
    if (seen.has(requestId)) return yield* send(requestId, invalid);
    seen.add(requestId);
    if (phase !== (method === "initialize" ? "new" : "ready"))
      return yield* send(requestId, invalid);
    if (!["initialize", "ping", "tools/list", "tools/call"].includes(method))
      return yield* send(requestId, error(-32601, "Method not found"));
    const parsed = Schema.decodeUnknownOption(
      RequestBody,
      strict,
    )({ method, ...(params === undefined ? {} : { params }) });
    if (Option.isNone(parsed))
      return yield* send(requestId, error(-32602, "Invalid parameters"));
    if (!active()) return yield* send(requestId, denied);
    return yield* dispatch(requestId, parsed.value);
  });
  // Keep the input scope through the last reply and any producer joins.
  const input = processInput(host.input, recovery, revoke, handle).pipe(
    Effect.onError(stop),
    Effect.mapError((error) =>
      host.recovery ? PlanError.make({ phase: error.phase }) : error,
    ),
    recovery ? operatorScope(revoke, recovery.window.active) : Effect.scoped,
  );
  // Even clean EOF can stall in the input join. Cancellation still has
  // to withhold queued replies while this scope is closing.
  yield* recovery ? operatorGuard(revoke)(input) : input;
  // Include notifications made by other producers and the input finalizer.
  if (recovery?.window.notificationFailed) return yield* failed();
});
export const serveEnvironmentStdio = session.pipe(
  Effect.onError(() =>
    EnvironmentStdio.useSync(({ recovery }) => {
      if (recovery) refuseOperator(recovery);
    }),
  ),
  Effect.catchDefect(() => Effect.fail(failed())),
);
