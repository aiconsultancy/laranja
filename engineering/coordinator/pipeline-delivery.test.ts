import { expect, test } from "bun:test";

import { Clock, Effect, Scheduler, Schema } from "effect";

import { gatewayHandler } from "../../src/hosts/gateway.ts";
import { fixture as site } from "../../tests/site-fixture.ts";
import {
  binding,
  fixture,
  origin,
  request,
  trackedAccess,
  url,
} from "./managed-pipeline-fixture.ts";
import { readPipeline } from "./managed-pipeline.ts";
import { pipelineReader } from "./pipeline-reader.ts";

const routes = ["tools/list", "tools/call", "html", "json"] as const;

const prepare = Effect.fnUntraced(function* (
  method: (typeof routes)[number],
  cleanup: () => void,
  check: () => void,
) {
  const { db, reader, host } = yield* fixture;
  const bound: typeof host = {
    ...host,
    permitted(...args) {
      check();
      return host.permitted(...args);
    },
  };
  if (method === "html" || method === "json") {
    const input = request(reader, method === "html" ? url + "/view" : url);
    // Release of the cancellation listener precedes the final grant check.
    const remove = input.signal.removeEventListener.bind(input.signal);
    input.signal.removeEventListener = (
      ...args: Parameters<AbortSignal["removeEventListener"]>
    ) => {
      remove(...args);
      if (args[0] === "abort") cleanup();
    };
    return { read: readPipeline(db, bound, input) };
  }
  const env = {
    ...site().env,
    ACCESS_POLICY: yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy),
  };
  const input = new Request(origin + "/p/mcp", {
    method: "POST",
    headers: {
      "Cf-Access-Jwt-Assertion": reader,
      "Content-Type": "application/json",
    },
    body: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
      jsonrpc: "2.0",
      id: 1,
      method,
      ...(method === "tools/call" && {
        params: { name: "get_pipeline", arguments: {} },
      }),
    }),
  });
  Object.defineProperty(input, "bodyUsed", {
    get(): unknown {
      const used: unknown = Reflect.get(Request.prototype, "bodyUsed", input);
      if (used) cleanup();
      return used;
    },
  });
  return {
    read: gatewayHandler(
      trackedAccess,
      undefined,
      pipelineReader(db, bound),
    )(input, env),
  };
});

test.each([...routes, "control"] as const)(
  "the final %s grant sample and release survive a forced scheduler boundary",
  (method) =>
    Effect.gen(function* () {
      const fiber = yield* Effect.fiber;
      const source = yield* Clock.Clock;
      let cleaned = method === "control";
      let sampled = false;
      let delivered = false;
      let expired = false;
      const wall = () => {
        if (cleaned && !delivered) {
          sampled = true;
          // Force Effect 4.2.1's inline continuation limit. The map control
          // must yield before delivery or this probe no longer tests the gap.
          Reflect.set(fiber, "currentOpCount", 31);
        }
        return now + (expired ? 60000 : 0);
      };
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(wall),
        currentTimeMillisUnsafe: wall,
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        sleep: (duration) => source.sleep(duration),
      };
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = (running) => {
        if (running !== fiber || !sampled || delivered || expired) return false;
        expired = true;
        return true;
      };
      const { read } =
        method === "control"
          ? {
              read: Effect.map(Effect.void, () => {
                wall();
                return new Response();
              }),
            }
          : yield* prepare(
              method,
              () => {
                cleaned = true;
              },
              () => {},
            );
      const now = yield* Clock.currentTimeMillis;
      yield* read.pipe(
        Effect.flatMap((response) => {
          delivered = true;
          expect(response.status).toBe(200);
          expect(expired).toBe(method === "control");
          return Effect.void;
        }),
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(sampled).toBe(true);
      expect(delivered).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
);

for (const masked of [false, true])
  test.each(routes)(
    `cancelling the enclosing fiber at the last %s grant withholds the reply (masked=${masked})`,
    (method) => {
      const controller = new AbortController();
      let cleaned = false;
      let delivered = false;
      const command = Effect.gen(function* () {
        const { read } = yield* prepare(
          method,
          () => {
            cleaned = true;
          },
          () => {
            if (cleaned) controller.abort();
          },
        );
        yield* (masked ? Effect.uninterruptible : Effect.interruptible)(
          read.pipe(
            Effect.flatMap(() => {
              delivered = true;
              return Effect.void;
            }),
          ),
        );
      }).pipe(Effect.scoped);
      return Effect.gen(function* () {
        const execute = Effect.runPromiseExitWith(
          yield* Effect.context<never>(),
        );
        const result = yield* Effect.promise(() =>
          execute(command, { signal: controller.signal }),
        );
        expect(controller.signal.aborted).toBe(true);
        expect(delivered).toBe(false);
        expect(result._tag).toBe("Failure");
      }).pipe(Effect.runPromise);
    },
  );

test("interruption at MCP admission joins cancellation of the unread body", () => {
  const controller = new AbortController();
  return Effect.gen(function* () {
    const { db, host } = yield* fixture;
    let joined = false;
    const input = new Request(origin + "/p/mcp", {
      method: "POST",
      body: new ReadableStream<Uint8Array>({
        cancel() {
          return Bun.sleep(5).then(() => {
            joined = true;
          });
        },
      }),
    });
    const has = input.headers.has.bind(input.headers);
    input.headers.has = (key) => {
      controller.abort();
      return has(key);
    };
    const handler = gatewayHandler(
      trackedAccess,
      undefined,
      pipelineReader(db, host),
    );
    const execute = Effect.runPromiseExitWith(yield* Effect.context<never>());
    const result = yield* Effect.promise(() =>
      execute(Effect.andThen(Effect.yieldNow, handler(input, site().env)), {
        signal: controller.signal,
      }),
    );
    expect(result._tag).toBe("Failure");
    expect(controller.signal.aborted).toBe(true);
    expect(joined).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise);
});

test.each(["json", "html"])(
  "a %s lookup failure stays private through a scheduler yield",
  (mode) =>
    Effect.gen(function* () {
      const { db, host, reader } = yield* fixture;
      const input = request(reader, mode === "html" ? url + "/view" : url);
      let joined = false;
      const remove = input.signal.removeEventListener.bind(input.signal);
      input.signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") {
          joined = true;
        }
      };
      let withdrawn = false;
      let delivered = false;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = () => {
        if (!joined || withdrawn || delivered) return false;
        withdrawn = true;
        return true;
      };
      const read = readPipeline(
        db,
        {
          ...host,
          permitted(...args) {
            return !withdrawn && host.permitted(...args);
          },
          reader(who) {
            return { ...host.reader(who), read: () => Effect.interrupt };
          },
        },
        input,
      );
      yield* read.pipe(
        Effect.catch((failure) => {
          delivered = true;
          expect(failure.phase).toBe("grant");
          return Effect.void;
        }),
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(joined).toBe(true);
      expect(withdrawn).toBe(true);
      expect(delivered).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["authorization", "mcp-auth", "project", "mcp", "unscoped"] as const)(
  "abort before dispatch joins %s cleanup",
  (phase) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, host, reader } = yield* fixture;
      const env = {
        ...site().env,
        ACCESS_POLICY: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy),
      };
      if (phase === "unscoped") env.ACCESS_POLICY = site().env.ACCESS_POLICY;
      const authenticate = phase === "authorization" || phase === "mcp-auth";
      let verifierClosed = false;
      let bodyClosed = false;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      const stalled = Effect.callback<never>(() => {
        controller.abort();
        return Effect.delay(
          Effect.sync(() => {
            verifierClosed = true;
          }),
          "10 millis",
        );
      });
      const handle = gatewayHandler(
        authenticate ? () => stalled : trackedAccess,
        undefined,
        pipelineReader(db, host),
      );
      const input = new Request(
        origin +
          "/p/" +
          (phase === "mcp-auth" || phase === "mcp" || phase === "unscoped"
            ? "mcp"
            : "project"),
        {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Cf-Access-Jwt-Assertion": reader,
            "Content-Length": "1",
            "Content-Type": "application/json",
            "X-Laranja-Command": "1",
          },
          body: new ReadableStream<Uint8Array>(
            {
              pull() {
                controller.abort();
              },
              cancel() {
                return execute(
                  Effect.sync(() => {
                    bodyClosed = true;
                  }).pipe(Effect.delay("12 millis")),
                );
              },
            },
            { highWaterMark: 0 },
          ),
        },
      );
      const response = yield* handle(input, env).pipe(
        Effect.timeout("1 second"),
      );
      expect(response.status).toBe(403);
      expect(verifierClosed).toBe(authenticate);
      expect(bodyClosed).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);
