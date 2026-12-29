import { Clock, Context, Effect, Option, Schema, Scope, Stream } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import type { verifier } from "./access.ts";
import { EnvironmentQuery, EnvironmentView } from "./environment-contract.ts";
import { phasePage, PhasePage, PhaseQuery } from "./environment-events.ts";
import { operations } from "./project-operations.ts";

const version = "2025-11-25";
const strict = { onExcessProperty: "error" } as const;
const json = Schema.fromJsonString(Schema.Unknown);
const decode = Schema.decodeOption(json);
const encode = Schema.encodeOption(json);
const failed = () => PlanError.make({ phase: "evidence" });
const id = Schema.Union([
  Schema.Int.check(
    Schema.isBetween({
      minimum: Number.MIN_SAFE_INTEGER,
      maximum: Number.MAX_SAFE_INTEGER,
    }),
  ),
  Schema.String.check(Schema.isPattern(/^[a-zA-Z0-9_-]{1,64}$/)),
]);
const Message = Schema.Struct({
  jsonrpc: Schema.Literal("2.0"),
  id: Schema.optionalKey(id),
  method: Schema.String,
  params: Schema.optionalKey(Schema.Unknown),
});
const Empty = Schema.Record(Schema.String, Schema.Never);
const RequestBody = Schema.Union([
  Schema.Struct({
    method: Schema.Literal("initialize"),
    params: Schema.Struct({
      protocolVersion: Schema.Literal(version),
      capabilities: Schema.Record(Schema.String, Schema.Unknown),
      clientInfo: Schema.Struct({
        name: Schema.NonEmptyString,
        version: Schema.NonEmptyString,
      }),
    }),
  }),
  Schema.Struct({
    method: Schema.Literals(["ping", "tools/list"]),
    params: Schema.optionalKey(Empty),
  }),
  Schema.Struct({
    method: Schema.Literal("tools/call"),
    params: Schema.Union([
      Schema.Struct({
        name: Schema.Literal("get_environment"),
        arguments: Schema.optionalKey(EnvironmentQuery),
      }),
      Schema.Struct({
        name: Schema.Literal("get_environment_events"),
        arguments: PhaseQuery,
      }),
    ]),
  }),
]);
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
    // A synchronous, local binding and grant check. The host must fence
    // it through submission to write, with coherent suspension-aware time.
    readonly current: () => boolean;
    // Register the producer join in the request scope before returning
    // one response. Until that return, the host owns any open streams.
    readonly post: (
      body: string,
    ) => Effect.Effect<Response, PlanError, Scope.Scope>;
    // Wait for the local reader to be ready before the final grant check.
    // Submission transfers a complete frame to that reader synchronously.
    readonly writable: Effect.Effect<void, PlanError>;
    readonly write: (frame: Uint8Array) => undefined;
  }
>()("laranja/hosts/EnvironmentStdio") {}
type Host = typeof EnvironmentStdio.Service;
const limit = 256 * 1024;
const parseBytes = (bytes: Uint8Array) =>
  Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: failed,
  });
// Limit the rehearsal to JSON's ordinary serializer spelling. Whitespace
// outside strings is insignificant. Reject ambiguous duplicate keys before
// either endpoint can interpret different members of the same object.
function parse(text: string) {
  const parsed = decode(text);
  if (Option.isNone(parsed)) return parsed;
  const compact = text.replace(/"(?:[^"\\]|\\.)*"|\s+/g, (part) =>
    part.startsWith('"') ? part : "",
  );
  return Option.filter(parsed, (raw) => Option.contains(encode(raw), compact));
}

const jsonResponse = (response: Response) =>
  response.status === 200 &&
  !response.redirected &&
  response.headers.get("content-type")?.split(";")[0] === "application/json";
const gatewayReply = Effect.fnUntraced(function* (
  host: Host,
  request: string,
  requestId: Id,
  stop: () => void,
) {
  let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
  const revoke = () => {
    stop();
    return failed();
  };
  // Scope finalizers run in reverse order. Release even an unread body
  // before joining the producer, which may itself be waiting for cancel.
  const response = yield* Effect.acquireRelease(
    Effect.suspend(() => host.post(request)),
    (reply) => {
      if (reply.status === 401 || reply.status === 403) stop();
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
  const stream = response.body;
  const input = yield* Effect.try({
    try: () => {
      reader = stream.getReader();
      return reader;
    },
    catch: revoke,
  });
  const bytes = new Uint8Array(limit);
  let length = 0;
  while (true) {
    const part = yield* Effect.tryPromise({
      try: () => input.read(),
      catch: revoke,
    });
    if (part.done) break;
    if (part.value.length > limit - length) return yield* failed();
    bytes.set(part.value, length);
    length += part.value.length;
  }
  const raw = parse(yield* parseBytes(bytes.subarray(0, length)));
  if (Option.isNone(raw)) return yield* failed();
  const reply = yield* Schema.decodeUnknownEffect(ResponseBody)(
    raw.value,
    strict,
  );
  if (reply.id !== requestId) return yield* failed();
  if ("result" in reply) return reply;
  // Cleanup can outlive the deadline and replace this reply with a timeout.
  // Keep only the code across the producer join.
  const { code } = reply.error;
  if (code === -32003) stop();
  return { error: { code } };
});

function sameScope(
  scope: Host["actor"]["changeScope"],
  view: typeof EnvironmentView.Type,
) {
  return (
    scope &&
    view.scope ===
      [scope.organizationId, scope.projectId, "production"].join("/") &&
    (!view.platform || view.platform.target.scope === view.scope)
  );
}

const readable = (op: (typeof operations)[number]) =>
  (op.name === "get_environment" || op.name === "get_environment_events") &&
  op.tool.annotations.readOnlyHint;

const listTools = Effect.fnUntraced(function* (
  value: unknown,
  actor: Host["actor"],
) {
  const { tools } = yield* Schema.decodeUnknownEffect(List)(value, strict);
  const names = new Set<string>();
  for (const raw of tools) {
    const { name } = yield* Schema.decodeUnknownEffect(ToolName)(raw);
    if (names.has(name)) return yield* failed();
    names.add(name);
    const local = operations.find((op) => readable(op) && op.name === name);
    if (
      local &&
      (yield* Schema.encodeEffect(json)(raw)) !==
        (yield* Schema.encodeEffect(json)(local.tool))
    )
      return yield* failed();
  }
  return {
    tools: operations
      .filter(
        (op) => readable(op) && names.has(op.name) && actor.allowed("status"),
      )
      .map((op) => op.tool),
  };
});

const projectResult = Effect.fnUntraced(function* (
  command: Command,
  value: unknown,
  actor: Host["actor"],
) {
  switch (command.method) {
    case "initialize":
      return yield* Schema.decodeUnknownEffect(Server)(value, strict);
    case "ping":
      return yield* Schema.decodeUnknownEffect(Empty)(value, strict);
    case "tools/list":
      return yield* listTools(value, actor);
    case "tools/call": {
      const { content, structuredContent } = yield* Schema.decodeUnknownEffect(
        Structured,
      )(value, strict);
      const data =
        command.params.name === "get_environment"
          ? yield* Schema.decodeUnknownEffect(EnvironmentView)(
              structuredContent,
              strict,
            )
          : yield* Schema.decodeUnknownEffect(PhasePage)(
              structuredContent,
              strict,
            );
      const view = "snapshot" in data ? data.snapshot : data;
      if (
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
      if (text !== content[0].text) return yield* failed();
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
  revoke: () => void,
) {
  if (
    command.method === "tools/call" &&
    (!host.actor.allowed("status") ||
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
    ...(command.method === "tools/call" ? { params: command.params } : {}),
  });
  // Timeout can hide a defect in the request or in a producer join.
  // Latch each before leaving that stage, even during interruption.
  const stop = () => Effect.sync(revoke);
  const reply = yield* Effect.acquireUseRelease(
    Scope.make(),
    (scope) =>
      Scope.provide(gatewayReply(host, body, requestId, revoke), scope).pipe(
        Effect.tapDefect(stop),
      ),
    (scope, exit) => Scope.close(scope, exit).pipe(Effect.onError(stop)),
  );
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
  return { result: yield* projectResult(command, reply.result, host.actor) };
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

const session = Effect.gen(function* () {
  const host = yield* EnvironmentStdio;
  // The host must supply a monotonic clock that counts suspension time.
  const clock = yield* Clock.Clock;
  const status = host.actor.allowed("status");
  let valid = true;
  // Start before waiting for input. A rollback between samples must
  // never extend the lifetime of an authenticated session.
  let previousTick = clock.monotonicTimeNanosUnsafe();
  let previousWall = clock.currentTimeMillisUnsafe();
  let offset = BigInt(previousWall) * 1_000_000n - previousTick;
  const inTime = () => {
    // Include a pause during the wall read without adding past sampling
    // delays again. Each observation can only shorten the session.
    const before = clock.monotonicTimeNanosUnsafe();
    const now = clock.currentTimeMillisUnsafe();
    const after = clock.monotonicTimeNanosUnsafe();
    valid &&= before >= previousTick && after >= before && now >= previousWall;
    const sampled = BigInt(now) * 1_000_000n - before;
    if (sampled > offset) offset = sampled;
    const latest = Number((after + offset + 999_999n) / 1_000_000n);
    valid &&=
      host.actor.sessionActiveAt(now) && host.actor.sessionActiveAt(latest);
    previousTick = after;
    previousWall = now;
    return valid;
  };
  const active = () => {
    // Check expiry on both sides of the binding check. From a successful
    // current() through write the host holds the local grant fence.
    valid &&=
      inTime() &&
      host.actor.allowed("read") &&
      host.actor.allowed("status") === status &&
      host.current() &&
      inTime();
    return valid;
  };
  const seen = new Set<Id>();
  let phase: "new" | "initializing" | "ready" = "new";
  const send = (requestId: Id | null, value: object, check = false) =>
    host.writable.pipe(
      Effect.timeout("10 seconds"),
      Effect.mapError(failed),
      Effect.andThen(
        Effect.try({
          try: () => {
            const frame = line(requestId, value);
            const ready =
              check && !active()
                ? line(requestId, denied)
                : (frame ?? line(requestId, unavailable));
            if (!ready) throw failed();
            host.write(ready);
            return ready === frame;
          },
          catch: failed,
        }),
      ),
    );
  function notify(message: typeof Message.Type) {
    if (
      message.method === "notifications/initialized" &&
      phase === "initializing" &&
      (message.params === undefined || Schema.is(Empty)(message.params))
    )
      phase = "ready";
  }
  const handle = Effect.fnUntraced(function* (bytes: Uint8Array) {
    const text = yield* parseBytes(bytes).pipe(Effect.option);
    const raw = Option.flatMap(text, parse);
    if (Option.isNone(raw))
      return yield* send(null, error(-32700, "Parse error"));
    const message = Schema.decodeUnknownOption(Message, strict)(raw.value);
    if (Option.isNone(message)) return yield* send(null, invalid);
    const { id: requestId, method, params } = message.value;
    if (requestId === undefined) return notify(message.value);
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
    const reply = yield* exchange(host, requestId, parsed.value, () => {
      valid = false;
    }).pipe(
      Effect.timeout("10 seconds"),
      Effect.orElseSucceed(() => unavailable),
      Effect.catchDefect(() => {
        valid = false;
        return Effect.succeed(unavailable);
      }),
    );
    const sent = yield* send(requestId, reply, true);
    if (method === "initialize" && "result" in reply && sent)
      phase = "initializing";
  });
  const bytes = new Uint8Array(16384);
  let used = 0;
  let frames = 0;
  yield* Stream.runForEach(host.input, (chunk) =>
    Effect.gen(function* () {
      for (const byte of chunk) {
        if (byte === 10) {
          if (++frames > 128) return yield* failed();
          yield* handle(bytes.subarray(0, used));
          used = 0;
        } else {
          if (used === bytes.length) return yield* failed();
          bytes[used++] = byte;
        }
      }
    }),
  );
  if (used !== 0) return yield* failed();
});
export const serveEnvironmentStdio = session.pipe(
  Effect.catchDefect(() => Effect.fail(failed())),
);
