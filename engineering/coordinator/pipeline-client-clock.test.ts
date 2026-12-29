import { expect, test } from "bun:test";

import {
  Console,
  Effect,
  Clock,
  Duration,
  Deferred,
  Scheduler,
  Schema,
} from "effect";
import { customFetch } from "jose";

import { gateway, gatewayHandler } from "../../src/hosts/gateway.ts";
import {
  PipelineDeadline,
  projectCommand,
} from "../../src/hosts/project-cli.ts";
import {
  ConfigPlanInput,
  projectConfig,
} from "../../src/hosts/project-config.ts";
import { PipelineHandoff } from "../../src/hosts/project-operations.ts";
import { verificationClock } from "../../src/hosts/verification-clock.ts";
import {
  fixture as site,
  trackedKeyOptions,
} from "../../tests/site-fixture.ts";
import {
  binding,
  fixture,
  request,
  trackedAccess,
  origin,
} from "./managed-pipeline-fixture.ts";
import { pipelineAccess } from "./pipeline-access.ts";
import { pipelineReader } from "./pipeline-reader.ts";

test.each(["gap", "late timer", "expiry", "rewind", "construction"])(
  "the local CLI budgets the POST at dispatch (%s)",
  (mode) =>
    Effect.gen(function* () {
      const source = yield* Clock.Clock;
      let samples = 0;
      const deadline = 1000000000n;
      const dispatched =
        mode === "rewind"
          ? 1n
          : mode === "expiry"
            ? deadline
            : deadline - 12000000n;
      const budgets: number[] = [];
      let posted = false;
      let ran = false;
      const identity = () => {
        posted = true;
        return { origin, assertion: "local" };
      };
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        currentTimeMillis: source.currentTimeMillis,
        currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => {
          if (posted && mode === "construction") return deadline;
          samples++;
          if (samples === 1) return 200000000n;
          if (samples === 2 && mode === "late timer") return 300000000n;
          return dispatched;
        },
        sleep: (duration) => {
          budgets.push(Duration.toMillis(duration));
          return Effect.yieldNow;
        },
      };
      const read = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(deadline),
          identity,
          post: () =>
            Effect.suspend(() => {
              ran = true;
              return Effect.never;
            }),
        },
      });
      expect(
        (yield* Effect.flip(
          read.pipe(Effect.provideService(Clock.Clock, clock)),
        )).phase,
      ).toBe("access");
      expect(posted).toBe(
        mode === "gap" || mode === "late timer" || mode === "construction",
      );
      expect(ran).toBe(mode === "gap" || mode === "late timer");

      expect(budgets).toEqual(posted ? [12] : []);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("an effectful clock failure cannot be hidden by a later successful sample", () =>
  Effect.gen(function* () {
    const source = yield* Clock.Clock;
    let fault = true;
    const sampled = verificationClock(
      {
        currentTimeMillis: Effect.sync(() => {
          if (fault) throw new Error("offline clock unavailable");
          return 10;
        }),
        currentTimeMillisUnsafe: () => 10,
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        sleep: (duration) => source.sleep(duration),
      },
      0,
    );
    expect((yield* Effect.exit(sampled.clock.currentTimeMillis))._tag).toBe(
      "Failure",
    );
    fault = false;
    expect(yield* sampled.clock.currentTimeMillis).toBe(10);
    expect(sampled.validAt(() => true, 10, 10)).toBe(false);
  }).pipe(Effect.runPromise));

test.each([
  "abort",
  "post delay",
  "clone",
  "sync clone",
  "sync expiry",
  "sync abort",
  "already aborted",
])("early refusal at gateway admission joins cancellation on %s", (mode) => {
  const controller = new AbortController();
  return Effect.gen(function* () {
    const source = yield* Clock.Clock;
    const env = site().env;
    let posted = false;
    if (mode === "already aborted") controller.abort();
    let original: Request | undefined;
    let cloned = false;
    let verified = false;
    let delayed = false;
    const gate = gatewayHandler(() =>
      Effect.suspend(() => {
        verified = true;
        return Effect.fail(new Response(null, { status: 403 }));
      }),
    );
    const clock: Clock.Clock = {
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      currentTimeMillis: source.currentTimeMillis,
      currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => (delayed ? 1000000n : 0n),
      sleep: () => source.sleep(Duration.millis(15)),
    };
    const read = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(1000000n),
        identity: () => ({
          origin,
          assertion: "local",
          signal: controller.signal,
        }),
        post: (input) => {
          posted = true;
          original = input;
          expect(input.body).not.toBeNull();
          const substitute = () => {
            const copy = input.clone();
            cloned = true;
            return copy;
          };
          if (mode === "sync clone") return gate(substitute(), env);
          if (mode.startsWith("sync")) {
            if (mode === "sync abort") controller.abort();
            else delayed = true;
            return gate(input, env);
          }
          return Effect.suspend(() => {
            if (mode === "clone") return gate(substitute(), env);
            if (mode === "abort") controller.abort();
            else delayed = true;
            return gate(input, env);
          });
        },
      },
    });
    expect(
      (yield* Effect.flip(read.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(verified).toBe(false);
    expect(cloned).toBe(false);
    if (original) expect(original.bodyUsed).toBe(true);
    expect(posted).toBe(mode !== "already aborted");
  }).pipe(Effect.scoped, Effect.runPromise);
});

test("an operator disconnect joins the stalled post before gateway admission", () => {
  const controller = new AbortController();
  return Effect.gen(function* () {
    const started = yield* Deferred.make<void>();
    let joined = false;
    const deadline = (yield* Clock.monotonicTimeNanos) + 60_000_000_000n;
    const read = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        identity: () => ({
          origin,
          assertion: "local",
          signal: controller.signal,
        }),
        deadline: PipelineDeadline.make(deadline),
        post: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Effect.never),
            Effect.ensuring(
              Effect.delay(
                Effect.sync(() => {
                  joined = true;
                }),
                "15 millis",
              ),
            ),
          ),
      },
    });
    yield* Deferred.await(started).pipe(
      Effect.andThen(Effect.sync(() => controller.abort())),
      Effect.forkChild,
    );
    expect(
      (yield* Effect.flip(read.pipe(Effect.timeout("1 second"))))._tag,
    ).toBe("PlanError");
    expect(controller.signal.aborted).toBe(true);
    expect(joined).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise);
});

test.each(["keys", "dispatch"])("the read window closes during %s", (phase) =>
  Effect.gen(function* () {
    const { reader, now } = yield* fixture;
    const policy = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy);
    const source = yield* Clock.Clock;
    let selected = false;
    let accessed = false;
    let completed = false;
    let expired = false;
    const clock: Clock.Clock = {
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      currentTimeMillis: Effect.succeed(now * 1000),
      currentTimeMillisUnsafe: () => {
        if (selected) expired = true;
        // A wall-clock sample immediately after loading keys catches
        // expiry. Later effectful verification samples see a rewind.
        return (completed ? now + 60 : now) * 1000;
      },
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => (expired ? 60_000_000_000n : 0n),
      sleep: (duration) => source.sleep(duration),
    };
    if (phase === "keys") {
      const access = pipelineAccess((url) =>
        trackedKeyOptions[customFetch](url).then((reply) => {
          completed = true;
          return reply;
        }),
      );
      const checked = access(policy, request(reader), () => {
        completed = false;
      });
      expect(
        (yield* Effect.flip(
          checked.pipe(Effect.provideService(Clock.Clock, clock)),
        )).status,
      ).toBe(403);
      return;
    }
    const handle = gatewayHandler(trackedAccess, undefined, () => {
      selected = true;
      return {
        current: () => true,
        read: Effect.suspend(() => {
          accessed = true;
          return Effect.fail(new Response(null, { status: 403 }));
        }),
      };
    });
    const env = { ...site().env, ACCESS_POLICY: policy };
    const read = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(60_000_000_000n),
        identity: () => ({ origin, assertion: reader }),
        post: (input) => handle(input, env),
      },
    });
    expect(
      (yield* Effect.flip(read.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(expired).toBe(true);
    expect(accessed).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("local verification remembers expiry at key completion across a clock rewind", () =>
  Effect.gen(function* () {
    const { reader, now } = yield* fixture;
    const ACCESS_POLICY = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy);
    const source = yield* Clock.Clock;
    let at = now * 1000;
    const access = pipelineAccess((url) => {
      at = (now + 60) * 1000;
      return trackedKeyOptions[customFetch](url);
    });
    let completed = false;
    const checked = access(ACCESS_POLICY, request(reader), (_, end) => {
      expect(end).toBe((now + 60) * 1000);
      completed = true;
      at = now * 1000;
    }).pipe(
      Effect.provideService(Clock.Clock, {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(() => at),
        currentTimeMillisUnsafe: () => at,
        sleep: (duration) => source.sleep(duration),
      }),
    );
    expect((yield* Effect.flip(checked)).status).toBe(403);
    expect(completed).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise));

test("expiry inside a read grant stops the nested verification before key lookup", () =>
  Effect.gen(function* () {
    const { reader, host, db, users } = yield* fixture;
    const source = yield* Clock.Clock;
    const policy = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy);
    let grants = 0;
    let lookups = 0;
    const selected = pipelineReader(db, {
      ...host,
      permitted(...args) {
        grants++;
        return host.permitted(...args);
      },
      verify: pipelineAccess((url) => {
        lookups++;
        return trackedKeyOptions[customFetch](url);
      }),
    });
    const handle = gatewayHandler(trackedAccess, undefined, selected);
    const env = { ...site().env, ACCESS_POLICY: policy };
    const read = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(60_000_000_000n),
        identity: () => ({ origin, assertion: reader }),
        post: (input) => handle(input, env),
      },
    });
    const clock: Clock.Clock = {
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      currentTimeMillis: source.currentTimeMillis,
      currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe(),
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => (grants >= 2 ? 60_000_000_000n : 0n),
      sleep: (duration) => source.sleep(duration),
    };
    expect(
      (yield* Effect.flip(read.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(grants).toBeGreaterThanOrEqual(2);
    expect(lookups).toBe(0);
    expect(users).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "wrapped",
  "missing reader",
  "sink fault",
  "last sample",
  "gateway sample",
])("CLI handoff refuses %s", (phase) =>
  Effect.gen(function* () {
    const { db, reader, host, now } = yield* fixture;
    const env = {
      ...site().env,
      ACCESS_POLICY: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy),
    };
    let verified = 0;
    const verify: typeof trackedAccess = (...args) => {
      verified++;
      return trackedAccess(...args);
    };
    const selected = pipelineReader(db, host);
    const local = gatewayHandler(
      verify,
      undefined,
      phase === "missing reader" ? undefined : selected,
    );
    const handler = gateway(verify, undefined, selected);
    let status = 0;
    let empty = false;
    const command = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(60_000_000_000n),
        identity: () => ({ origin, assertion: reader }),
        post: (input) =>
          phase === "wrapped"
            ? Effect.promise(() => handler.fetch(new Request(input), env)).pipe(
                Effect.tap((response) =>
                  Effect.sync(() => {
                    status = response.status;
                  }),
                ),
              )
            : Effect.suspend(() => {
                sampling = phase === "gateway sample";
                return local(input, env).pipe(
                  Effect.tap((reply) =>
                    Effect.sync(() => {
                      sampling = false;
                      status = reply.status;
                      empty = reply.body === null;
                    }),
                  ),
                );
              }),
      },
    });
    let sampling = false;
    let expired = false;
    let calls = 0;
    let expireAt = Infinity;
    const lines: unknown[] = [];
    const source = yield* Clock.Clock;
    const wall = () => (now + (expired ? 60 : 0)) * 1000;
    const clock: Clock.Clock = {
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      currentTimeMillis: Effect.sync(wall),
      currentTimeMillisUnsafe: wall,
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () => {
        if (sampling && ++calls >= expireAt) expired = true;
        return 0n;
      },
      sleep: (duration) => source.sleep(duration),
    };
    const sink = new Proxy(yield* Console.Console, {
      get(target, key, receiver): unknown {
        if (key !== "log") return Reflect.get(target, key, receiver);
        if (phase === "sink fault") throw new Error("private");
        sampling = phase === "last sample";
        return (line: unknown) => {
          sampling = false;
          lines.push(line);
        };
      },
    });
    const read = command.pipe(
      Effect.provideService(Console.Console, sink),
      Effect.provideService(Clock.Clock, clock),
    );
    if (phase === "last sample" || phase === "gateway sample") {
      yield* read;
      expect(lines).toHaveLength(1);
      expect(calls).toBeGreaterThan(0);
      expireAt = calls;
      calls = 0;
      lines.length = 0;
    }
    const result = yield* Effect.result(read);
    if (phase === "wrapped" || phase === "missing reader") {
      expect(status).toBe(403);
      expect(verified).toBe(0);
    }
    if (phase === "gateway sample") {
      expect(expired).toBe(true);
      expect(status).toBe(403);
      expect(empty).toBe(true);
    }
    if (phase === "last sample") expect(expired).toBe(true);
    expect(lines).toHaveLength(0);
    expect(result._tag === "Failure" && result.failure.phase).toBe(
      phase === "sink fault" ? "output" : "access",
    );
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("grant withdrawal during retention with a valid JWT withholds the gateway reply", () =>
  Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    const env = {
      ...site().env,
      ACCESS_POLICY: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy),
    };
    let retained = false;
    let refused = false;
    const selected = pipelineReader(db, {
      ...host,
      reader(who) {
        const original = host.reader(who);
        return {
          ...original,
          eligible(...args) {
            if (retained) refused = true;
            return !retained && original.eligible(...args);
          },
        };
      },
    });
    let status = 0;
    let empty = false;
    const handle = gatewayHandler(trackedAccess, undefined, selected);
    const command = projectCommand(["pipeline", "get", "--json"], {
      pipeline: {
        deadline: PipelineDeadline.make(
          (yield* Clock.Clock).monotonicTimeNanosUnsafe() + 60_000_000_000n,
        ),
        identity: () => ({ origin, assertion: reader }),
        post: (input) =>
          handle(input, env).pipe(
            Effect.updateService(
              PipelineHandoff,
              (handoff) =>
                handoff && {
                  ...handoff,
                  retain(...args) {
                    retained = handoff.retain(...args);
                    return retained;
                  },
                },
            ),
            Effect.tap((reply) =>
              Effect.sync(() => {
                status = reply.status;
                empty = reply.body === null;
              }),
            ),
          ),
      },
    });
    const result = yield* Effect.result(command);
    expect(retained).toBe(true);
    expect(status).toBe(403);
    expect(empty).toBe(true);
    expect(refused).toBe(true);
    expect(result._tag === "Failure" && result.failure.phase).toBe("access");
  }).pipe(Effect.scoped, Effect.runPromise));

test("an unrelated route ignores a Pipeline header", () =>
  Effect.gen(function* () {
    const handle = gatewayHandler(trackedAccess);
    const request = new Request(origin + "/unrelated", {
      headers: { "X-Laranja-Pipeline-CLI": "1" },
    });
    expect((yield* handle(request, site().env)).status).toBe(404);
  }).pipe(Effect.runPromise));

test.each(["logger", "grant", "control"])(
  "CLI invocation cancellation at the synchronous sink (%s)",
  (mode) => {
    const controller = new AbortController();
    const lines: string[] = [];
    let handingOff = false;
    const command = Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const env = {
        ...site().env,
        ACCESS_POLICY: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy),
      };
      const handler = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, {
          ...host,
          permitted(...args) {
            if (handingOff && mode === "grant") controller.abort();
            return host.permitted(...args);
          },
        }),
      );
      const logger = yield* Console.Console;
      const sink = new Proxy(logger, {
        get(target, key, receiver): unknown {
          if (key !== "log") return Reflect.get(target, key, receiver);
          handingOff = true;
          if (mode === "logger") controller.abort();
          return (text: string) => lines.push(text);
        },
      });
      yield* projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(
            (yield* Clock.monotonicTimeNanos) + 60_000_000_000n,
          ),
          identity: () => ({ origin, assertion: reader }),
          post: (input) => handler(input, env),
        },
      }).pipe(Effect.provideService(Console.Console, sink));
    }).pipe(Effect.scoped);
    return Effect.gen(function* () {
      const execute = Effect.runPromiseExitWith(yield* Effect.context<never>());
      const result = yield* Effect.promise(() =>
        execute(command, { signal: controller.signal }),
      );
      expect(handingOff).toBe(true);
      expect(controller.signal.aborted).toBe(mode !== "control");
      expect(lines).toHaveLength(mode === "control" ? 1 : 0);
      expect(result._tag).toBe(mode === "control" ? "Success" : "Failure");
    }).pipe(Effect.runPromise);
  },
);

// releaseUnread inspects bodyUsed after the route has encoded its reply.
// Keep the real request and body, advancing authority only at that boundary.
function atCleanup(input: Request, change: () => void, unread = false) {
  if (unread && input.body) {
    // Unscoped requests have an unread body at the gateway boundary.
    const cancel = input.body.cancel.bind(input.body);
    Object.defineProperty(input.body, "cancel", {
      value() {
        change();
        return cancel();
      },
    });
    return input;
  }
  Object.defineProperty(input, "bodyUsed", {
    get(): unknown {
      const used: unknown = Reflect.get(Request.prototype, "bodyUsed", input);
      if (used) change();
      return used;
    },
  });
  return input;
}

test.each([
  ["cli", "expiry"],
  ["cli", "deadline"],
  ["cli", "grant"],
  ["cli", "disconnect"],
  ["mcp", "expiry"],
  ["mcp", "grant"],
  ["mcp", "disconnect"],
  ["discovery", "expiry"],
  ["no selection", "expiry"],
  ["no scope", "expiry"],
  ["unscoped cli", "expiry"],
  ["unscoped cli", "deadline"],
  ["unscoped cli", "disconnect"],
] as const)(
  "the %s response is withheld on %s in request cleanup",
  (route, reason) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, reader, host, now, users } = yield* fixture;
      const { env } = site();
      if (route !== "no scope" && route !== "unscoped cli")
        env.ACCESS_POLICY = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy);
      const source = yield* Clock.Clock;
      let cleaned = false;
      const cleanup = () => {
        cleaned = true;
        if (reason === "disconnect") controller.abort();
      };
      const wall = () =>
        (now + (cleaned && reason === "expiry" ? 60 : 0)) * 1000;
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(wall),
        currentTimeMillisUnsafe: wall,
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () =>
          cleaned && reason === "deadline" ? 60_000_000_000n : 0n,
        sleep: (duration) => source.sleep(duration),
      };
      const handle = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, {
          ...host,
          current: () => (route === "no selection" ? undefined : binding),
          permitted: (...args) =>
            !(cleaned && reason === "grant") && host.permitted(...args),
        }),
      );
      const responses: Response[] = [];
      const post = (input: Request) =>
        handle(atCleanup(input, cleanup, route === "unscoped cli"), env).pipe(
          Effect.tap((response) =>
            Effect.sync(() => {
              responses.push(response);
            }),
          ),
          Effect.provideService(Clock.Clock, clock),
          // Observe the actual gateway reply even when the CLI disconnects.
          Effect.uninterruptible,
        );
      if (route === "cli" || route === "unscoped cli") {
        const cli = projectCommand(["pipeline", "get", "--json"], {
          pipeline: {
            deadline: PipelineDeadline.make(60_000_000_000n),
            identity: () => ({
              origin,
              assertion: reader,
              signal: controller.signal,
            }),
            post,
          },
        });
        expect(
          (yield* Effect.flip(
            cli.pipe(Effect.provideService(Clock.Clock, clock)),
          )).phase,
        ).toBe("access");
      } else {
        yield* post(
          new Request(origin + "/p/mcp", {
            method: "POST",
            headers: {
              "Cf-Access-Jwt-Assertion": reader,
              "Content-Type": "application/json",
            },
            signal: controller.signal,
            body:
              route === "mcp"
                ? '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_pipeline","arguments":{}}}'
                : '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
          }),
        );
      }
      expect(cleaned).toBe(true);
      expect(users).toHaveLength(route === "cli" || route === "mcp" ? 1 : 0);
      expect(responses).toHaveLength(1);
      expect(responses[0]?.status).toBe(403);
      expect(responses[0]?.body).toBeNull();
      expect(responses[0]?.headers.get("Cache-Control")).toBe("no-store");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test.each(["project", "mcp"])(
  "disconnect during %s cleanup preserves a completed settings write",
  (route) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, host, signed } = yield* fixture;
      const { env } = site();
      env.ACCESS_POLICY = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy);
      const owner = yield* signed("owner");
      const actor = yield* trackedAccess(env.ACCESS_POLICY, request(owner));
      const config = projectConfig(env.STORE, actor);
      const { apply } = yield* config.plan(
        yield* Schema.decodeEffect(ConfigPlanInput)({
          expected: 0,
          guidance: "Review",
          warningHours: 3,
        }),
      );
      const params = { name: "apply_project_config", arguments: apply };
      const body = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(
        route === "mcp"
          ? { jsonrpc: "2.0", id: 1, method: "tools/call", params }
          : params,
      );
      const input = new Request(origin + "/p/" + route, {
        method: "POST",
        body,
        signal: controller.signal,
        headers: {
          "Cf-Access-Jwt-Assertion": owner,
          "X-Laranja-Command": "1",
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
        },
      });
      const handle = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, host),
      );
      const response = yield* handle(
        atCleanup(input, () => controller.abort()),
        env,
      );
      expect(controller.signal.aborted).toBe(true);
      expect(response.status).toBe(200);
      expect(Number((yield* config.get({})).revision)).toBe(1);
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test.each(["tools/list", "tools/call"])(
  "the final %s grant sample and release survive a forced scheduler boundary",
  (method) =>
    Effect.gen(function* () {
      const { db, reader, host, now } = yield* fixture;
      const env = {
        ...site().env,
        ACCESS_POLICY: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy),
      };
      const handler = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, host),
      );
      const request = new Request(origin + "/p/mcp", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": reader,
          "Content-Type": "application/json",
        },
        body: yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))(
          {
            jsonrpc: "2.0",
            id: 1,
            method,
            ...(method === "tools/call" && {
              params: { name: "get_pipeline", arguments: {} },
            }),
          },
        ),
      });
      const fiber = yield* Effect.fiber;
      const source = yield* Clock.Clock;
      let cleaned = false;
      let sampled = false;
      let delivered = false;
      let expired = false;
      const wall = () => {
        if (cleaned && !delivered) {
          sampled = true;
          // Place just this test fiber at Effect 4.2.1's inline continuation
          // boundary. A map at this point defers delivery to the run loop.
          Reflect.set(fiber, "currentOpCount", 31);
        }
        return (now + (expired ? 60 : 0)) * 1000;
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
      yield* handler(
        atCleanup(request, () => {
          cleaned = true;
        }),
        env,
      ).pipe(
        Effect.flatMap((response) => {
          delivered = true;
          expect(response.status).toBe(200);
          expect(expired).toBe(false);
          return Effect.void;
        }),
        Effect.provideService(Clock.Clock, clock),
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(sampled).toBe(true);
      expect(delivered).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
);
