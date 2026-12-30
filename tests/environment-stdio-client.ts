import { Clock, Effect, Schema, type Scope, Stream } from "effect";

import { Timestamp } from "../src/hosts/diagnostic-time.ts";
import {
  operatorCheckpoint,
  recoveryWindow,
  refuseOperator,
  type RecoveryWindow,
  type OperatorClock,
} from "../src/hosts/environment-clock.ts";
import {
  EnvironmentStdio,
  serveEnvironmentStdio,
} from "../src/hosts/environment-stdio.ts";
import {
  operations,
  environmentTool,
} from "../src/hosts/project-operations.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { directEnvironmentView } from "./environment-client-fixture.ts";
import { heldGateway } from "./held-gateway-fixture.ts";
import { owner, policy, trackedAccess } from "./site-fixture.ts";

export const jsonrpc = "2.0";
export const initialize = {
  jsonrpc,
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-11-25",
    capabilities: {},
    clientInfo: { name: "ünit", version: "0.1.0" },
  },
};
export const ready = { jsonrpc, method: "notifications/initialized" };
export const start = [initialize, ready];
export const list = { jsonrpc, method: "tools/list", id: 2 };
export const get = {
  jsonrpc,
  method: "tools/call",
  id: 3,
  params: { name: "get_environment", arguments: {} },
};
export const operation = "publish-welcome";
export const events = {
  ...get,
  id: "events-4",
  params: { name: "get_environment_events", arguments: { operation } },
};
export const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
export const bytes = (...messages: readonly unknown[]) =>
  Buffer.from(messages.map((m) => encode(m) + "\n").join(""));
export const decode = Schema.decodeSync(Schema.fromJsonString(Schema.Unknown));
export const readerIdentity = Effect.fnUntraced(function* () {
  const raw = encode({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "welcome" },
  });
  const actor = yield* trackedAccess(
    raw,
    new Request("https://example.org/p/mcp", {
      headers: { "Cf-Access-Jwt-Assertion": owner },
    }),
  );
  return actor;
});

export const gatewayView = (id: string | number, value: unknown) =>
  Response.json({
    id,
    jsonrpc,
    result: {
      content: [{ type: "text", text: encode(value) }],
      structuredContent: value,
    },
  });
type Pause = (refused: boolean) => Effect.Effect<void>;
const catalogue = operations
  .filter((op) => op.name === "get_environment")
  .map((op) => environmentTool(op.tool, true));
const discovery = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      method: Schema.Literal("tools/list"),
      id: Schema.Int,
    }),
  ),
  { onExcessProperty: "error" },
);
export const client = Effect.fnUntraced(function* (
  respond: (value: unknown) => Response,
  stop = false,
  after?: string,
  request: unknown = get,
  recovery: boolean | "expire-at-output" | "retry" = false,
  {
    capacity,
    capacityCleanup,
    operatorClock,
    pauseAfterCurrent,
    input,
    join,
    beforeReply,
    shareRefusal,
    sharedWindow,
    beforeReady = [],
  }: {
    capacity?: (
      refused: boolean,
    ) => Effect.Effect<void, PlanError, Scope.Scope>;
    capacityCleanup?: Effect.Effect<void>;
    operatorClock?: OperatorClock;
    pauseAfterCurrent?: { elapsed: bigint; authorityMs: number };
    input?: Stream.Stream<Uint8Array>;
    join?: Pause;
    beforeReply?: Effect.Effect<void, never, Scope.Scope>;
    shareRefusal?: () => void;
    sharedWindow?: RecoveryWindow;
    beforeReady?: readonly unknown[];
  } = {},
) {
  const frames = bytes(
    initialize,
    ...beforeReady,
    ready,
    ...(recovery
      ? []
      : [{ ...get, id: 11, params: { name: "act_environment" } }]),
    request,
    ...(recovery === "retry"
      ? []
      : [
          {
            ...events,
            params: { ...events.params, arguments: { operation, after } },
          },
        ]),
    ...(recovery ? [{ ...get, id: 12 }] : []),
  );
  const actor = yield* readerIdentity();
  const clock = yield* Clock.Clock;
  const source = operatorClock ?? clock;
  let elapsed = 0n;
  const timer = {
    currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
    monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe() + elapsed,
  };
  const openWindow = () => {
    const checkpoint = operatorCheckpoint(timer);
    return recoveryWindow(
      timer,
      checkpoint,
      Timestamp.make(
        checkpoint.wall + (pauseAfterCurrent?.authorityMs ?? 60_000),
      ),
      () => true,
    );
  };
  const window = sharedWindow ?? openWindow();
  if (pauseAfterCurrent) elapsed = 5_000_000_000n;
  // Expire the original confirmation during a sub-ten-second output wait.
  if (recovery === "expire-at-output") elapsed = 25_000_000_000n;
  const output: unknown[] = [];
  const calls: string[] = [];
  // The implicit catalogue request is real transport work. Count it, but
  // keep fault injection on the client's original request and its cleanup.
  const readAt = recovery && request !== list ? 3 : 2;
  let refused = false;
  const refuse = () => {
    shareRefusal?.();
    refused = true;
  };
  const session = serveEnvironmentStdio.pipe(
    Effect.provideService(EnvironmentStdio, {
      actor,
      ...(recovery
        ? {
            recovery: {
              expected: heldGateway,
              window,
              refuse,
            },
          }
        : {}),
      current: () => {
        if (!recovery) return true;
        const eligible = !refused && window.active();
        if (pauseAfterCurrent && calls.length === readAt)
          elapsed = pauseAfterCurrent.elapsed;
        return eligible;
      },
      writable: Effect.gen(function* () {
        if (capacity && output.length === 1) {
          const wait = capacity(refused);
          // Surface a private capacity failure before our own cleanup.
          yield* capacityCleanup
            ? wait.pipe(
                Effect.onError(() =>
                  Effect.sync(() => refuseOperator({ window, refuse })),
                ),
                Effect.ensuring(capacityCleanup),
              )
            : wait;
        }
        if (recovery === "expire-at-output" && calls.length === readAt)
          elapsed = 30_001_000_000n;
      }),
      input:
        input ??
        Stream.fromIterable(Array.from(frames, (n) => Uint8Array.of(n))),
      post: (body) =>
        Effect.gen(function* () {
          calls.push(body);
          if (calls.length === 1)
            return Response.json({
              jsonrpc,
              id: 1,
              result: {
                protocolVersion: "2025-11-25",
                capabilities: { tools: {} },
                serverInfo: { name: "laranja", version: "0.1.0" },
              },
            });
          if (readAt === 3 && calls.length === 2) {
            const { id } = yield* discovery(body).pipe(Effect.orDie);
            return Response.json({ jsonrpc, id, result: { tools: catalogue } });
          }
          if (beforeReply && calls.length === readAt) yield* beforeReply;
          if (join && calls.length === readAt)
            yield* Effect.addFinalizer(() => join(refused));
          return respond({
            jsonrpc,
            id: 3,
            result: {
              content: [{ type: "text", text: encode(directEnvironmentView) }],
              structuredContent: directEnvironmentView,
            },
          });
        }),
      write: (frame) => {
        if (stop && output.length === 2)
          throw PlanError.make({ phase: "output" });
        output.push(decode(Buffer.from(frame).toString()));
      },
    }),
  );
  const outcome = yield* Effect.result(session);
  return { calls, output, outcome, refused };
});
