import { expect, test } from "bun:test";

import {
  Clock,
  Deferred,
  Fiber,
  Effect,
  Schema,
  Console,
  Scheduler,
} from "effect";
import { customFetch } from "jose";

import { gateway, gatewayHandler } from "../../src/hosts/gateway.ts";
import { ManagedTestHistory } from "../../src/hosts/managed-runs.ts";
import {
  PipelineDeadline,
  projectCommand,
} from "../../src/hosts/project-cli.ts";
import {
  fixture as site,
  trackedKeyOptions,
} from "../../tests/site-fixture.ts";
import {
  trackedAccess,
  origin,
  binding,
  request,
  fixture,
} from "./managed-pipeline-fixture.ts";
import { readPipeline } from "./managed-pipeline.ts";
import { pipelineAccess } from "./pipeline-access.ts";
import { pipelineReader } from "./pipeline-reader.ts";

const projectRequest = (body: string, reader: string) =>
  new Request(origin + "/p/project", {
    method: "POST",
    body,
    headers: {
      "X-Laranja-Command": "1",
      "Content-Type": "application/json",
      "Content-Length": String(Buffer.byteLength(body)),
      "Cf-Access-Jwt-Assertion": reader,
    },
  });

test("the signed project CLI and MCP share one selected Pipeline result and lose access together", () =>
  Effect.gen(function* () {
    const { db, reader, signed, host, run } = yield* fixture;
    const env = {
      ...site().env,
      ACCESS_POLICY: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy),
    };
    let allowed = true;

    let atHandoff = false;
    let advance = 0n;
    const operator: typeof host & { eligible: boolean } = {
      ...host,
      eligible: true,
      reader(who) {
        const source = host.reader(who);
        return {
          ...source,
          eligible: (setup, entry) =>
            this.eligible && source.eligible(setup, entry),
        };
      },
      canDiscloseHistory: (who, destination) => {
        if (atHandoff) advance = 60_000_000_000n;
        return allowed && host.canDiscloseHistory(who, destination);
      },
    };
    const selected = pipelineReader(db, operator);
    const app = gateway(trackedAccess, undefined, selected);
    const post = Effect.fnUntraced(function* (
      token: string,
      payload: unknown,
      worker: ReturnType<typeof gateway> = app,
    ) {
      const body = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(payload);
      const input = new Request(origin + "/p/mcp", {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
          "Cf-Access-Jwt-Assertion": token,
        },
      });
      const reply = yield* Effect.promise<Response>(() =>
        worker.fetch(input, env),
      );
      expect(reply.headers.get("Cache-Control")).toContain("no-store");
      if (reply.status === 403) {
        expect(yield* Effect.promise(() => reply.text())).toBe("");
        return reply.status;
      }
      return yield* Effect.promise<unknown>(() => reply.json());
    });
    const name = "get_pipeline";
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const rpc = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: {} },
    };
    const tools = Effect.fnUntraced(function* (
      worker: ReturnType<typeof gateway> = app,
    ) {
      const reply = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          result: Schema.Struct({
            tools: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        }),
      )(yield* post(reader, list, worker));
      return reply.result.tools.map((tool) => tool.name);
    });
    expect(yield* tools()).toContain(name);
    expect(yield* tools(gateway(trackedAccess))).not.toContain(name);
    expect(yield* post(reader, rpc, gateway(trackedAccess))).toMatchObject({
      error: { code: -32602 },
    });
    expect(
      yield* tools(
        gateway(
          trackedAccess,
          undefined,
          pipelineReader(db, {
            ...host,
            sessionCurrent: () => false,
          }),
        ),
      ),
    ).not.toContain(name);
    const standalone = gatewayHandler(trackedAccess);
    const unsupported = yield* standalone(
      projectRequest('{"name":"get_pipeline","arguments":{}}', reader),
      env,
    );
    expect(unsupported.status).toBe(400);
    const local = gatewayHandler(trackedAccess, undefined, selected);
    let elapsed = 0;
    const source = yield* Clock.Clock;
    const clock: Clock.Clock = {
      currentTimeNanos: source.currentTimeNanos,
      currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
      monotonicTimeNanos: source.monotonicTimeNanos,
      monotonicTimeNanosUnsafe: () =>
        source.monotonicTimeNanosUnsafe() + advance,
      currentTimeMillis: Effect.sync(
        () => source.currentTimeMillisUnsafe() + elapsed,
      ),
      currentTimeMillisUnsafe: () => source.currentTimeMillisUnsafe() + elapsed,
      sleep: (duration: Parameters<typeof source.sleep>[0]) =>
        source.sleep(duration),
    };
    let transport = local;
    const endpoint = {
      deadline: PipelineDeadline.make(
        source.monotonicTimeNanosUnsafe() + 60_000_000_000n,
      ),
      identity: () => ({ origin, assertion: reader }),
      post: (request: Request) => transport(request, env),
    };
    const logger = yield* Console.Console;
    const lines: unknown[] = [];
    let sinkFailure = false;
    let lateSink = false;
    const client = (local: boolean) =>
      projectCommand(
        ["pipeline", "get", "--json"],
        local ? { pipeline: endpoint } : undefined,
      ).pipe(
        Effect.provideService(
          Console.Console,
          new Proxy(logger, {
            get(target, key, receiver): unknown {
              if (key === "log" && lateSink) advance = 60_000_000_000n;
              if (key === "log")
                return (...args: unknown[]) => {
                  if (sinkFailure) throw new Error("failed sink");
                  return lines.push(...args);
                };
              return Reflect.get(target, key, receiver);
            },
          }),
        ),
      );
    expect(yield* Effect.flip(client(false))).toMatchObject({
      phase: "access",
    });
    const cli = client(true);
    yield* cli;
    sinkFailure = true;
    expect((yield* Effect.flip(cli)).phase).toBe("output");
    sinkFailure = false;
    const raw = yield* Schema.decodeUnknownEffect(Schema.String)(lines[0]);
    const history = yield* Schema.decodeEffect(
      Schema.fromJsonString(ManagedTestHistory),
    )(raw, { onExcessProperty: "error" });
    expect(history.test).toMatchObject({
      status: "failed",
      durationMs: 412,
      runId: run.id,
    });
    expect(yield* post(yield* signed(""), rpc)).toMatchObject({
      result: { structuredContent: history },
    });
    transport = (request, env) =>
      local(request, env).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            expect(response.status).toBe(200);
            elapsed = 61_000;
          }),
        ),
      );
    expect(
      (yield* Effect.flip(cli.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(lines).toHaveLength(1);
    transport = local;
    elapsed = 0;
    transport = (request, env) =>
      local(request, env).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            atHandoff = true;
          }),
        ),
      );
    expect(
      (yield* Effect.flip(cli.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(advance).toBe(60_000_000_000n);
    advance = 0n;
    let refused: Response | undefined;
    transport = (request, env) =>
      local(request, env).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            refused = response;
          }),
        ),
      );
    expect(
      (yield* Effect.flip(cli.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    const final = refused;
    if (!final) return yield* Effect.die("No gateway response");
    expect(final.status).toBe(403);
    expect(yield* Effect.promise(() => final.text())).toBe("");
    advance = 0n;
    atHandoff = false;
    transport = (request, env) =>
      Effect.promise(() => app.fetch(request, env)).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            refused = response;
          }),
        ),
      );
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(refused?.status).toBe(403);
    expect(refused?.body).toBeNull();
    transport = local;
    lateSink = true;
    expect(
      (yield* Effect.flip(cli.pipe(Effect.provideService(Clock.Clock, clock))))
        .phase,
    ).toBe("access");
    expect(lines).toHaveLength(1);
    lateSink = false;
    advance = 0n;
    const substitute = yield* signed("");
    const call = '{"name":"get_pipeline","arguments":{}}';
    for (const replacement of [
      (_: Request, env: Parameters<typeof local>[1]) =>
        local(projectRequest(call, substitute), env),
      (request: Request, env: Parameters<typeof local>[1]) => {
        request.headers.set("Cf-Access-Jwt-Assertion", substitute);
        return local(request, env);
      },
      (request: Request, env: Parameters<typeof local>[1]) =>
        local(request, env).pipe(Effect.forkChild, Effect.flatMap(Fiber.join)),
      () => Effect.succeed(new Response("{}")),
      () => Effect.die("private"),
      (request: Request, env: Parameters<typeof local>[1]) =>
        local(request, env).pipe(Effect.map((response) => response.clone())),
    ]) {
      transport = replacement;
      expect((yield* Effect.flip(cli)).phase).toBe("access");
    }
    transport = local;
    expect(lines).toHaveLength(1);
    transport = (request, env) =>
      local(request, env).pipe(
        Effect.tap((response) =>
          Effect.sync(() => {
            expect(response.status).toBe(200);
            operator.eligible = false;
          }),
        ),
      );
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(lines).toHaveLength(1);
    operator.eligible = true;
    transport = local;
    const direct = yield* readPipeline(db, host, request(reader));
    expect<unknown>(yield* Effect.promise(() => direct.json())).toEqual(
      history,
    );
    expect(
      yield* post(reader, {
        ...rpc,
        params: { name, arguments: { serviceId: "other" } },
      }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(yield* post(yield* signed("owner"), rpc)).toMatchObject({
      error: { code: -32003 },
    });
    // Lose just this attempt after the signed result is decoded. The
    // gateway must still withhold the finished MCP envelope.
    const revoked = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      if (!access) return;
      return {
        ...access,
        read: access.read.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              operator.eligible = false;
            }),
          ),
        ),
      };
    });
    expect(yield* post(reader, rpc, revoked)).toBe(403);
    expect(operator.eligible).toBe(false);
    operator.eligible = true;
    const unavailable = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      return (
        access && {
          ...access,
          read: Effect.fail(new Response("private", { status: 503 })),
        }
      );
    });
    expect(yield* post(reader, rpc, unavailable)).toBe(403);
    const defective = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      return access && { ...access, read: Effect.die("private") };
    });
    expect(yield* post(reader, rpc, defective)).toBe(403);
    for (const read of [
      Effect.interrupt,
      Effect.succeed({
        ...history,
        scope: {
          ...history.scope,
          projectId:
            ManagedTestHistory.fields.scope.fields.projectId.make("foreign"),
        },
      }),
    ]) {
      const bad = gateway(trackedAccess, undefined, (...args) => {
        const access = selected(...args);
        return access && { ...access, read };
      });
      expect(yield* post(reader, rpc, bad)).toBe(403);
    }
    let checked = false;
    transport = gatewayHandler(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      if (!access) return;
      return {
        ...access,
        current: () => {
          if (!operator.eligible) checked = true;
          return access.current();
        },
        read: access.read.pipe(
          Effect.flatMap(() => {
            operator.eligible = false;
            return Effect.fail(new Response("private", { status: 503 }));
          }),
        ),
      };
    });
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(operator.eligible).toBe(false);
    expect(checked).toBe(true);
    expect(lines).toHaveLength(1);
    operator.eligible = true;
    transport = local;
    const other = gateway(
      trackedAccess,
      undefined,
      pipelineReader(db, {
        ...host,
        current: () => ({
          ...binding,
          destination: {
            ...binding.destination,
            origin: "https://other.example.org",
          },
        }),
      }),
    );
    expect(yield* tools(other)).not.toContain(name);
    expect(yield* post(reader, rpc, other)).toMatchObject({
      error: { code: -32003 },
    });
    const inconsistent = gateway(
      trackedAccess,
      undefined,
      pipelineReader(db, {
        ...host,
        current: () => ({
          ...binding,
          setup: {
            ...binding.setup,
            discovery: { ...binding.setup.discovery, base: "f".repeat(40) },
          },
        }),
      }),
    );
    expect(yield* tools(inconsistent)).not.toContain(name);
    const { discovery: catalog } = binding.setup;
    for (const services of [[], [...catalog.services, ...catalog.services]]) {
      const selection = gateway(
        trackedAccess,
        undefined,
        pipelineReader(db, {
          ...host,
          current: () => ({
            ...binding,
            setup: { ...binding.setup, discovery: { ...catalog, services } },
          }),
        }),
      );
      expect(yield* tools(selection)).not.toContain(name);
    }
    for (const patch of [
      { choices: { root: binding.setup.catalog.root, head: "f".repeat(40) } },
      { execution: undefined },
      { execution: { ...binding.setup.execution, command: "other" } },
      {
        execution: {
          ...binding.setup.execution,
          image: "registry.example.org/web@sha256:" + "f".repeat(64),
        },
      },
    ]) {
      const stale = gateway(
        trackedAccess,
        undefined,
        pipelineReader(db, {
          ...host,
          current: () => ({
            ...binding,
            setup: { ...binding.setup, ...patch },
          }),
        }),
      );
      expect(yield* tools(stale)).not.toContain(name);
    }
    let inspected = false;
    const unrelated = gateway(trackedAccess, undefined, () => {
      inspected = true;
      throw new Error("private");
    });
    expect(
      yield* post(
        reader,
        {
          ...rpc,
          params: { name: "get_project_config_schema", arguments: {} },
        },
        unrelated,
      ),
    ).toHaveProperty("result");
    expect(inspected).toBe(false);
    expect(yield* tools(unrelated)).not.toContain(name);
    expect(inspected).toBe(true);
    allowed = false;
    expect(yield* tools()).not.toContain(name);
    expect(yield* post(reader, rpc)).toMatchObject({ error: { code: -32003 } });
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(lines).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise));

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

const discovery = (token: string, signal?: AbortSignal, call = false) =>
  new Request(origin + "/p/mcp", {
    method: "POST",
    body: call
      ? '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_pipeline","arguments":{}}}'
      : '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    headers: {
      "Content-Type": "application/json",
      "Cf-Access-Jwt-Assertion": token,
    },
    ...(signal ? { signal } : {}),
  });
const localEnv = Effect.gen(function* () {
  return {
    ...site().env,
    ACCESS_POLICY: yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy),
  };
});

test.each([
  "discovery",
  "read",
  "nested",
  "expiry",
  "clock fault adapter",
  "clock fault binding",
  "clock fault authentication",
  "clock fault dispatch",
  "clock fault discovery",
  "project without handoff",
] as const)(
  "Pipeline %s refuses an expired or rewound session after key retrieval",
  (phase) =>
    Effect.gen(function* () {
      const { db, reader, host, now, users } = yield* fixture;
      const env = yield* localEnv;
      let at = now * 1000;
      let fault = false;
      let threw = false;
      let selections = 0;
      let verifications = 0;
      let permits = 0;
      const access = pipelineAccess((url) => {
        verifications++;
        at += 1000;
        return trackedKeyOptions[customFetch](url);
      });
      const check: typeof access = (...args) =>
        access(...args).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (phase === "discovery") at -= 500;
              if (phase === "clock fault authentication") fault = true;
            }),
          ),
        );
      const source = yield* Clock.Clock;
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(() => at),
        currentTimeMillisUnsafe: () => {
          if (fault) {
            fault = false;
            threw = true;
            throw new Error("local clock unavailable");
          }
          return at;
        },
        sleep: (duration: Parameters<typeof source.sleep>[0]) =>
          source.sleep(duration),
      };
      const handle = gatewayHandler(check, undefined, (...args) => {
        selections++;
        const selected = pipelineReader(db, {
          ...host,
          verify: access,
          permitted(...params) {
            if (phase === "nested" && verifications === 2 && ++permits === 1)
              at += 1000;
            return host.permitted(...params);
          },
          canDiscloseHistory(...params) {
            if (phase === "nested" && permits === 2) at -= 500;
            if (phase === "expiry") at = (now + 60) * 1000;
            if (phase === "clock fault binding") fault = true;
            return host.canDiscloseHistory(...params);
          },
        })(...args);
        if (!selected) return;
        fault = phase.startsWith("clock fault");
        if (phase === "clock fault adapter") args[3].currentTimeMillisUnsafe();
        return {
          ...selected,
          read: Effect.suspend(() => {
            if (phase === "read") at -= 500;
            return selected.read;
          }),
        };
      });
      const response = yield* handle(
        phase === "project without handoff"
          ? projectRequest('{"name":"get_pipeline","arguments":{}}', reader)
          : discovery(
              reader,
              undefined,
              phase === "read" ||
                phase === "nested" ||
                phase === "clock fault dispatch",
            ),
        env,
      ).pipe(Effect.provideService(Clock.Clock, clock));
      const text = yield* Effect.promise(() => response.text());
      expect(threw).toBe(phase.startsWith("clock fault"));
      if (phase === "project without handoff") expect(selections).toBe(0);
      expect(users).toHaveLength(0);
      expect(response.status).toBe(403);
      expect(text).toBe("");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  "request",
  "interrupt",
  "nested",
  "nested request",
  "body",
] as const)(
  "Pipeline key lookup drains independently on %s cancellation",
  (mode) => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const env = yield* localEnv;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      let closed = false;
      let calls = 0;
      const started = yield* Deferred.make<void>();
      const access = pipelineAccess((url, { signal }) => {
        if (++calls !== (mode.startsWith("nested") ? 2 : 1))
          return trackedKeyOptions[customFetch](url);
        if (mode === "body")
          return Promise.resolve(
            new Response(
              new ReadableStream<Uint8Array>(
                {
                  pull(controller) {
                    void started.pipe(
                      Deferred.succeed<void>(undefined),
                      execute,
                    );
                    signal.addEventListener(
                      "abort",
                      () => {
                        void Effect.sync(() => {
                          closed = true;
                          controller.error(new Error("cancelled"));
                        }).pipe(Effect.delay("15 millis"), execute);
                      },
                      { once: true },
                    );
                  },
                },
                { highWaterMark: 0 },
              ),
            ),
          );
        return execute(
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.delay(
                Effect.sync(() => {
                  closed = true;
                }),
                "10 millis",
              ),
            ),
          ),
          { signal },
        );
      });
      const handle = gatewayHandler(
        access,
        undefined,
        pipelineReader(db, { ...host, verify: access }),
      );
      const first = yield* Effect.forkChild(
        handle(
          discovery(reader, cancel.signal, mode.startsWith("nested")),
          env,
        ),
      );
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(handle(discovery(reader), env));
      yield* Effect.yieldNow;
      if (mode.endsWith("request")) {
        cancel.abort();
        expect((yield* Fiber.join(first)).status).toBe(403);
      } else {
        yield* Fiber.interrupt(first);
        expect(cancel.signal.aborted).toBe(false);
      }
      expect(closed).toBe(true);
      const reply = yield* Fiber.join(second);
      expect(yield* Effect.promise(() => reply.text())).toContain(
        "get_pipeline",
      );
    }).pipe(Effect.timeout("2 seconds"), Effect.scoped, Effect.runPromise);
  },
);

test.each(["interrupt", "timeout", "deadline", "expired"])(
  "the local CLI joins the operator gateway on %s",
  (mode) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const env = yield* localEnv;
      const started = yield* Deferred.make<void>();
      let closed = false;
      const handle = gatewayHandler(
        () =>
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.delay(
                Effect.sync(() => {
                  closed = true;
                }),
                "15 millis",
              ),
            ),
          ),
        undefined,
        pipelineReader(db, host),
      );
      const start = yield* Clock.monotonicTimeNanos;
      let submitted = false;
      const read = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(
            start +
              (mode === "deadline"
                ? 300_000_000n
                : mode === "expired"
                  ? 0n
                  : 60_000_000_000n),
          ),
          identity: () => ({ origin, assertion: reader }),
          post: (input) => {
            submitted = true;
            return handle(input, env);
          },
        },
      });
      if (mode === "deadline" || mode === "expired") {
        expect((yield* Effect.flip(read)).phase).toBe("access");
        expect(submitted).toBe(mode === "deadline");
        expect(closed).toBe(submitted);
        return;
      }
      if (mode === "interrupt") {
        const worker = yield* read.pipe(Effect.forkChild);
        yield* Deferred.await(started);
        yield* Fiber.interrupt(worker);
      } else {
        expect(
          (yield* Effect.flip(read.pipe(Effect.timeout("200 millis"))))._tag,
        ).toBe("TimeoutError");
      }
      expect(closed).toBe(true);
    }).pipe(Effect.timeout("3 seconds"), Effect.scoped, Effect.runPromise),
);

test.each(["project", "mcp"] as const)(
  "a session expiring during key retrieval cannot write settings through %s",
  (path) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, host, signed, now } = yield* fixture;
      const { env, values } = site();
      env.ACCESS_POLICY = (yield* localEnv).ACCESS_POLICY;
      const owner = yield* signed("owner");
      const source = yield* Clock.Clock;
      let at = now * 1000;
      let cancelOnEdit = false;
      let armed = false;
      let expired = false;
      let force = false;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = () => {
        if (!armed || expired) return false;
        expired = true;
        at = (now + 60) * 1000;
        return true;
      };
      let editing = false;
      let expireOnPolicy = false;
      const policyText = env.ACCESS_POLICY;
      Object.defineProperty(env, "ACCESS_POLICY", {
        get() {
          if (editing && expireOnPolicy) at = (now + 60) * 1000;
          return policyText;
        },
      });
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(() => at),
        currentTimeMillisUnsafe: () => {
          if (force && editing) armed = true;
          if (cancelOnEdit && editing) controller.abort();
          return at;
        },
        sleep: (duration) => source.sleep(duration),
      };
      let delay = 0;
      const access = pipelineAccess((url) => {
        at += delay;
        return trackedKeyOptions[customFetch](url);
      });
      let expireOnEdit = false;
      const handle = gatewayHandler(
        (...args) =>
          access(...args).pipe(
            Effect.map((actor) => ({
              ...actor,
              canApproveChange(principal) {
                const allowed = actor.canApproveChange(principal);
                editing = true;
                if (expireOnEdit) at = (now + 60) * 1000;
                return allowed;
              },
            })),
          ),
        undefined,
        pipelineReader(db, host),
      );
      const send = Effect.fnUntraced(function* (name: string, args: unknown) {
        const input = { name, arguments: args };
        const rpc = path === "mcp" && name === "apply_project_config";
        const body = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(
          rpc
            ? { jsonrpc: "2.0", id: 1, method: "tools/call", params: input }
            : input,
        );
        const request = projectRequest(body, owner);
        editing = false;
        return yield* handle(
          new Request(
            rpc
              ? new Request(origin + "/p/mcp", {
                  method: "POST",
                  headers: request.headers,
                  body,
                })
              : request,
            cancelOnEdit ? { signal: controller.signal } : {},
          ),
          env,
        ).pipe(Effect.provideService(Clock.Clock, clock));
      });
      const plan = yield* send("plan_project_config", {
        expected: 0,
        guidance: "Review",
        warningHours: 3,
      });
      expect(plan.status).toBe(200);
      const { apply } = yield* Schema.decodeUnknownEffect(
        Schema.Struct({ apply: Schema.Unknown }),
      )(yield* Effect.promise(() => plan.json()));
      const before = new Map(values);
      const stale = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )({ name: "apply_project_config", arguments: apply });
      const read = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          deadline: PipelineDeadline.make(
            source.monotonicTimeNanosUnsafe() + 60_000_000_000n,
          ),
          identity: () => ({ origin, assertion: owner }),
          post: () => handle(projectRequest(stale, owner), env),
        },
      });
      expect((yield* Effect.flip(read)).phase).toBe("access");
      expect(values).toEqual(before);
      delay = 60_000;
      expect((yield* send("apply_project_config", apply)).status).toBe(403);
      expect(values).toEqual(before);
      at = now * 1000;
      delay = 0;
      expireOnPolicy = true;
      expect((yield* send("apply_project_config", apply)).status).toBe(403);
      expect(at).toBe((now + 60) * 1000);
      expect(values).toEqual(before);
      expireOnPolicy = false;
      at = now * 1000;
      expireOnEdit = true;
      expect((yield* send("apply_project_config", apply)).status).toBe(403);
      expect(at).toBe((now + 60) * 1000);
      expect(values).toEqual(before);
      expireOnEdit = false;
      at = now * 1000;
      cancelOnEdit = true;
      expect((yield* send("apply_project_config", apply)).status).toBe(403);
      expect(controller.signal.aborted).toBe(true);
      expect(values).toEqual(before);
      cancelOnEdit = false;
      force = true;
      at = now * 1000;
      const delayed = yield* send("apply_project_config", apply).pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(expired).toBe(true);
      expect(values).toEqual(before);
      expect(delayed.status).toBe(403);
      force = false;
      at = now * 1000;
      delay = 59_999;
      expect((yield* send("apply_project_config", apply)).status).toBe(200);
      expect(values).not.toEqual(before);
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test("an indeterminate installed host check refuses both discovery and signed history", () =>
  Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    const env = yield* localEnv;
    for (const result of [undefined, null, 1]) {
      const invalid = Object.defineProperty({ ...host }, "sessionCurrent", {
        value: () => result,
      });
      const handle = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, invalid),
      );
      const reply = yield* handle(discovery(reader), env);
      expect(yield* Effect.promise(() => reply.text())).not.toContain(
        "get_pipeline",
      );
      expect(
        (yield* Effect.flip(readPipeline(db, invalid, request(reader)))).phase,
      ).toBe("grant");
    }
  }).pipe(Effect.scoped, Effect.runPromise));
