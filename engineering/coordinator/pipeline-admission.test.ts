import { expect, test } from "bun:test";

import { Effect, Scheduler, Schema } from "effect";

import { pipelineMarker } from "../../src/hosts/gateway-input.ts";
import { gatewayHandler } from "../../src/hosts/gateway.ts";
import { mcp } from "../../src/hosts/mcp.ts";
import { atDispatch, projectCall } from "../../src/hosts/project-operations.ts";
import { projectSession } from "../../src/hosts/project-route.ts";
import { fixture as site } from "../../tests/site-fixture.ts";
import {
  binding,
  fixture,
  origin,
  request,
  trackedAccess,
} from "./managed-pipeline-fixture.ts";

test.each([
  ["project", "before"],
  ["mcp", "before"],
  ["project", "after"],
  ["mcp", "after"],
] as const)(
  "%s checks expiry at handler entry (force a yield %s the last sample)",
  (route, when) =>
    Effect.gen(function* () {
      const { now, signed } = yield* fixture;
      const policy = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy);
      const actor = yield* trackedAccess(
        policy,
        request(yield* signed("owner")),
      );
      const fiber = yield* Effect.fiber;
      let samples = 0;
      let expired = false;
      let entered = false;
      const current = () => {
        samples++;
        return actor.sessionActiveAt((now + (expired ? 60 : 0)) * 1000);
      };
      // Each route checks before dispatch and at lazy handler entry.
      // MCP also checks once after reading the body.
      const last = route === "mcp" ? 3 : 2;
      const arm = when === "before" ? last - 1 : last;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = (running) => {
        if (running !== fiber || samples < arm || expired || entered)
          return false;
        expired = true;
        return true;
      };
      const handler = () =>
        Effect.suspend(() => {
          entered = true;
          return Effect.fail(new Response(null, { status: 503 }));
        });
      const base = projectSession(
        site().env.STORE,
        actor,
        {
          signal: yield* Effect.abortSignal,
          environment: undefined,
          authenticate: Effect.succeed(actor),
        },
        () => Effect.die("unexpected production read"),
        () => Effect.die("unexpected event read"),
      );
      const invoke =
        route === "project"
          ? projectCall(
              {
                ...base,
                dispatchCurrent: current,
                config: { ...base.config, get: handler },
              },
              { name: "get_project_config" },
            ).pipe(
              Effect.match({
                onFailure: (failure) => failure,
                onSuccess: () => new Response(),
              }),
            )
          : mcp(
              new Request(origin + "/p/mcp", {
                method: "POST",
                headers: { "Content-Type": "application/json" },
                body: yield* Schema.encodeEffect(
                  Schema.fromJsonString(Schema.Unknown),
                )({
                  jsonrpc: "2.0",
                  id: 1,
                  method: "tools/call",
                  params: {
                    name: "import_preview",
                    arguments: {
                      repository: "https://github.com/Example/Welcome",
                    },
                  },
                }),
              }),
              Effect.succeed([]),
              undefined,
              handler,
              undefined,
              undefined,
              undefined,
              undefined,
              current,
            );
      const reply = yield* invoke.pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(samples).toBe(last);
      // The scheduler can expire the session before the final sample.
      // Once sampled, the lazy handler must enter in the same turn.
      expect(expired).toBe(when === "before");
      expect(entered).toBe(when === "after");
      if (entered) return;
      if (route === "project") expect(reply.status).toBe(403);
      else
        expect(yield* Effect.promise(() => reply.json())).toMatchObject({
          error: { code: -32003 },
        });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["abort", "abort and throw"])(
  "marked project admission joins cleanup without a reader (%s)",
  (mode) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      let joined = false;
      const input = new Request(origin + "/p/project", {
        method: "POST",
        headers: { [pipelineMarker]: "1" },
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
        const present = has(key);
        controller.abort();
        // Cleanup must use the admission result, even if the request changes.
        input.headers.delete(key);
        if (mode === "abort and throw") throw new Error("interrupted");
        return present;
      };
      const handler = gatewayHandler(trackedAccess);
      const execute = Effect.runPromiseExitWith(yield* Effect.context<never>());
      const result = yield* Effect.promise(() =>
        execute(Effect.andThen(Effect.yieldNow, handler(input, site().env)), {
          signal: controller.signal,
        }),
      );
      expect(result._tag).toBe("Failure");
      expect(controller.signal.aborted).toBe(true);
      expect(joined).toBe(true);
    }).pipe(Effect.runPromise);
  },
);

test.each([true, false])(
  "tracked dispatch preserves the caller's write mask (%s)",
  (masked) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const execute = Effect.runPromiseExitWith(yield* Effect.context<never>());
      let joined = false;
      const write = Effect.gen(function* () {
        controller.abort();
        yield* Effect.yieldNow;
        joined = true;
      });
      const call = atDispatch(
        () => true,
        () => write,
        () => Effect.die("unexpected refusal"),
      );
      yield* Effect.promise(() =>
        execute(
          Effect.andThen(
            Effect.yieldNow,
            masked ? Effect.uninterruptible(call) : call,
          ),
          { signal: controller.signal },
        ),
      );
      expect(controller.signal.aborted).toBe(true);
      expect(joined).toBe(masked);
    }).pipe(Effect.runPromise);
  },
);
