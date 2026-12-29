import { Clock, Duration, Effect, Schema, Stream } from "effect";
import { customFetch, exportJWK, generateKeyPair, SignJWT } from "jose";

import { Policy, verifier } from "../src/hosts/access.ts";
import { sha } from "../src/hosts/build.ts";
import {
  EnvironmentStdio,
  serveEnvironmentStdio,
} from "../src/hosts/environment-stdio.ts";
import { gatewayHandler } from "../src/hosts/gateway.ts";
import { PlanError } from "../src/preview-plan/index.ts";

const failed = () => PlanError.make({ phase: "evidence" });
const rehearsal = Effect.gen(function* () {
  const mode = process.argv[2];
  const issuer = "https://test.cloudflareaccess.com";
  const audience = "a".repeat(64);
  const scope = "studio/welcome/production";
  const uri = "https://example.org/p/mcp";
  const service = mode === "peer" ? "peer.access" : "agent.access";
  const principal = "service:" + service;
  const policy = yield* Schema.decodeEffect(Policy)({
    issuer,
    audience,
    changeScope: { organizationId: "studio", projectId: "welcome" },
    members: [{ principal, team: "readers" }],
    grants: [
      {
        team: "readers",
        preview: "Viewer",
        production: mode === "reader" ? null : "Viewer",
      },
    ],
  });
  const raw = yield* Schema.encodeEffect(Schema.fromJsonString(Policy))(policy);
  const keys = yield* Effect.promise(() => generateKeyPair("RS256"));
  const jwk = yield* Effect.promise(() => exportJWK(keys.publicKey));
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const signed = yield* Effect.promise(() =>
    new SignJWT({
      type: "app",
      sub: "",
      common_name: service,
      iss: issuer,
      aud: [audience],
      iat: now,
      exp: now + 60,
    })
      .setProtectedHeader({ alg: "RS256", kid: "test" })
      .sign(keys.privateKey),
  );
  const authorize = verifier(
    {
      [customFetch]: async (url) =>
        url === issuer + "/cdn-cgi/access/certs"
          ? Response.json({ keys: [{ ...jwk, kid: "test" }] })
          : new Response(null, { status: 403 }),
    },
    "tracked",
  );
  const handle = gatewayHandler(authorize, () => Effect.die(failed()));
  const headers = {
    "Cf-Access-Jwt-Assertion": signed,
    "Content-Type": "application/json",
    "MCP-Protocol-Version": "2025-11-25",
  };
  const actor = yield* authorize(raw, new Request(uri, { headers }));
  let current = true;
  const delayedJoin =
    mode === "stall-rpc-denial" ||
    mode === "stall-http-denial" ||
    mode === "stall-post-defect";
  let stalled = false;
  let coordinatorCalls = 0;
  let posts = 0;
  let cancelled = false;
  let expired = false;
  let reversed = false;
  let elapsed = 0n;
  let pause = false;
  let checking = false;
  let revokeAtDelivery = false;
  let stopped: Promise<void> = Promise.resolve();
  const abortError = new Error("private-token");
  const respond = async (name: string, request: Request) => {
    coordinatorCalls++;
    if (
      name !== scope ||
      request.url !== "https://coordinator.invalid/_environment" ||
      request.headers.get("Cf-Access-Jwt-Assertion") !== signed ||
      (await request.text()) !== "{}"
    )
      return new Response(null, { status: 403 });
    if (
      mode === "stall-body" ||
      mode === "stall-error" ||
      mode === "discard-body" ||
      mode === "reject-discard" ||
      mode === "reject-read" ||
      mode === "slow-denial"
    ) {
      if (!stalled) {
        stalled = true;
        return new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              if (mode === "reject-read") {
                controller.error(new Error("private-token"));
                return;
              }
              controller.enqueue(new TextEncoder().encode("{"));
              if (mode === "stall-error")
                request.signal.addEventListener(
                  "abort",
                  () => {
                    controller.error(abortError);
                    stopped = Bun.sleep(75).then(() => {
                      cancelled = true;
                    });
                  },
                  { once: true },
                );
            },
            async cancel() {
              await Bun.sleep(mode === "slow-denial" ? 480 : 10);
              if (mode === "reject-discard") throw new Error("private-token");
              cancelled = mode === "discard-body" || request.signal.aborted;
            },
          }),
          {
            status:
              mode === "slow-denial"
                ? 403
                : mode === "discard-body" || mode === "reject-discard"
                  ? 409
                  : 200,
          },
        );
      }
      if (!cancelled) return new Response(null, { status: 403 });
    }
    if (mode === "stall" || mode === "stall-staging") {
      if (!stalled) {
        stalled = true;
        if (mode === "stall-staging") await Bun.sleep(460);
        return new Promise<Response>((resolve) => {
          const abort = () => {
            cancelled = true;
            resolve(new Response(null, { status: 503 }));
          };
          if (request.signal.aborted) abort();
          else request.signal.addEventListener("abort", abort, { once: true });
        });
      }
      if (!cancelled) return new Response(null, { status: 409 });
    }
    if (mode === "hold")
      return new Response("/private/path private-token", { status: 409 });
    if (mode === "refused")
      return new Response("/private/path private-token", { status: 403 });
    if (mode === "revoke") current = false;
    if (mode === "reverse") reversed = true;
    if (mode === "expire") expired = true;
    // The wall clock now looks current, despite a full minute passing.
    if (mode === "rollback") elapsed = 60_000_000_000n;
    if (mode === "suspend") pause = true;
    if (mode === "suspend-in-grant") checking = true;
    if (mode === "revoke-at-delivery") revokeAtDelivery = true;
    return Response.json({
      scope,
      generation: 1,
      current: sha("welcome"),
      previous: null,
      changeId: null,
      candidate: null,
      evidence: sha("welcome-evidence"),
      phase: "idle",
      health: "healthy",
      observedAt: 1_797_603_660_000,
      blockers: [],
      actions: [],
      direct: {
        serviceId: "welcome",
        tests: "Not run",
        planId: sha("direct-welcome"),
      },
      history: [
        {
          result: "verified",
          actor: "service:observer.access",
          generation: 1,
        },
        {
          result: "executing",
          actor: "service:runner.access",
          generation: 1,
        },
        { result: "approved", actor: "user:check", generation: 0 },
        { result: "reserved", actor: "user:owner", generation: 0 },
      ].map((row) => ({ ...row, operation: "publish-welcome" })),
    });
  };
  // Only fully buffered local replies reach the existing gateway binding.
  // Wait for this fixture's independent producer cleanup as well as fetch.
  let pending: Promise<Response> | undefined;
  const buffered = async (name: string, request: Request) => {
    const response = await respond(name, request);
    const { status, body } = response;
    if (status === 403 || status === 401) current = false;
    if (!body) return response;
    const reader = body.getReader();
    let closing: Promise<void> | undefined;
    const streamFailure = (cause: unknown) => {
      // Only this known abort supplies a separate cleanup promise joined
      // below. An unexpected producer error is never a clean 409.
      if (cause !== abortError || !request.signal.aborted) current = false;
    };
    const cancel = () => {
      closing ??= reader.cancel().catch(streamFailure);
    };
    request.signal.addEventListener("abort", cancel, { once: true });
    try {
      if (!response.ok || request.signal.aborted) {
        cancel();
        return new Response(null, { status });
      }
      const bytes = new Uint8Array(256 * 1024);
      let used = 0;
      while (true) {
        const part = await reader.read().catch((cause: unknown) => {
          streamFailure(cause);
          throw failed();
        });
        if (request.signal.aborted) throw failed();
        if (part.done)
          return new Response(bytes.subarray(0, used), {
            status,
            headers: response.headers,
          });
        if (part.value.length > bytes.length - used) {
          cancel();
          throw failed();
        }
        bytes.set(part.value, used);
        used += part.value.length;
      }
    } finally {
      request.signal.removeEventListener("abort", cancel);
      await closing;
      reader.releaseLock();
    }
  };
  const environment = {
    ACCESS_POLICY: raw,
    ENVIRONMENT_SCOPE: scope,
    STORE: {
      head: async () => null,
      get: async () => null,
      put: async () => null,
    },
    ENVIRONMENTS: {
      getByName: (name: string) => ({
        fetch(request: Request) {
          pending = buffered(name, request);
          return pending;
        },
      }),
    },
  };
  const clock = yield* Clock.Clock;
  const time: Clock.Clock = {
    currentTimeMillis: clock.currentTimeMillis,
    currentTimeMillisUnsafe: () => {
      if (pause) elapsed = 60_000_000_000n;
      if (revokeAtDelivery) current = false;
      if (reversed) return (now - 1) * 1000;
      return expired ? (now + 60) * 1000 : clock.currentTimeMillisUnsafe();
    },
    currentTimeNanos: clock.currentTimeNanos,
    currentTimeNanosUnsafe: () => clock.currentTimeNanosUnsafe(),
    monotonicTimeNanos: clock.monotonicTimeNanos,
    monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe() + elapsed,
    sleep: (d) =>
      clock.sleep(
        deliveries === 1 &&
          (mode?.startsWith("stall") ||
            mode === "no-reader" ||
            mode === "slow-discard" ||
            mode === "slow-denial") &&
          Duration.toMillis(d) === 10000
          ? Duration.millis(350)
          : d,
      ),
  };
  const post: typeof EnvironmentStdio.Service.post = Effect.fnUntraced(
    function* (body: string) {
      yield* drained;
      posts++;
      if (
        (mode === "stall-join" || mode === "stall-join-defect") &&
        deliveries === 1
      ) {
        const closed = Promise.withResolvers<void>();
        yield* Effect.addFinalizer(() =>
          Effect.promise(async () => {
            await closed.promise;
            await Bun.sleep(10);
            cancelled = true;
            if (mode === "stall-join-defect") throw new Error("private-token");
          }),
        );
        return new Response(
          new ReadableStream<Uint8Array>({
            cancel() {
              closed.resolve();
            },
          }),
          { headers: { "content-type": "application/json" } },
        );
      }
      if (delayedJoin && deliveries === 1) {
        yield* Effect.addFinalizer(() => Effect.sleep("480 millis"));
        if (mode === "stall-post-defect")
          return yield* Effect.die("private-token");
        if (mode === "stall-http-denial")
          return new Response("private-token", { status: 403 });
        return Response.json({
          jsonrpc: "2.0",
          id: 3,
          error: {
            code: -32003,
            message: "private-token",
            data: { detail: "/private/path" },
          },
        });
      }
      if (
        (mode === "stall-gateway" ||
          mode === "stall-handoff" ||
          mode === "slow-discard") &&
        deliveries === 1
      ) {
        if (mode === "stall-handoff")
          yield* Effect.addFinalizer(() => Effect.sleep("480 millis"));
        const reading = mode === "stall-gateway";
        const response = new Response(
          new ReadableStream<Uint8Array>({
            async cancel() {
              if (mode === "slow-discard") await Bun.sleep(480);
              // Exercise both a locked reader and an unread body.
              cancelled = response.body?.locked === reading;
              if (reading) throw new Error("private-token");
            },
          }),
          {
            status: reading ? 200 : 503,
            headers: { "content-type": "application/json" },
          },
        );
        return response;
      }
      if (
        (mode === "stall-join" ||
          mode === "stall-handoff" ||
          mode === "slow-discard") &&
        deliveries === 2 &&
        !cancelled
      )
        return yield* failed();
      yield* Effect.addFinalizer(() =>
        Effect.promise(async () => {
          await pending?.catch(() => undefined);
          pending = undefined;
          await stopped;
        }),
      );
      return yield* handle(
        new Request(uri, { method: "POST", headers, body }),
        environment,
      );
    },
  );
  // The authenticated reader lives here. Transfer a complete frame to its
  // pending read, with no intervening IO, queue or partial writes. Only
  // the test harness sees the synthetic transcript on process stdout.
  let receive: ((frame: Uint8Array) => void) | undefined;
  let previous: Promise<boolean> = Promise.resolve(true);
  let deliveries = 0;
  const drained = Effect.tryPromise({
    try: () => previous,
    catch: failed,
  }).pipe(Effect.flatMap((ok) => (ok ? Effect.void : Effect.fail(failed()))));
  const writable = Effect.gen(function* () {
    yield* drained;
    if (mode === "no-reader" && deliveries === 1) return yield* Effect.never;
    const pending = new Promise<Uint8Array>((resolve) => {
      receive = resolve;
    });
    previous = pending
      .then(
        async (frame) =>
          (await Bun.write(Bun.stdout, frame)) === frame.length &&
          mode !== "mirror-failure",
      )
      .catch(() => false);
    if (mode === "expire-under-backpressure" && deliveries === 2) {
      yield* Effect.yieldNow;
      expired = true;
    }
  });
  const result = yield* serveEnvironmentStdio.pipe(
    Effect.provideService(EnvironmentStdio, {
      input: Stream.fromReadableStream({
        evaluate: () => Bun.stdin.stream(),
        onError: failed,
      }),
      actor,
      current: () => {
        if (checking) elapsed = 60_000_000_000n;
        return (
          current &&
          actor.principal === principal &&
          environment.ACCESS_POLICY === raw
        );
      },
      post,
      writable,
      write(frame) {
        if (!receive) throw failed();
        const take = receive;
        receive = undefined;
        take(frame);
        deliveries++;
      },
    }),
    Effect.provideService(Clock.Clock, time),
    Effect.result,
  );
  if (
    (mode === "reject-discard" || mode === "reject-read") &&
    coordinatorCalls !== 1
  )
    return yield* failed();
  if (delayedJoin && (posts !== 2 || !current)) return yield* failed();
  if (
    (mode === "stall-gateway" || mode === "stall-join-defect") &&
    (posts !== 2 || !cancelled)
  )
    return yield* failed();
  if (mode === "mirror-failure") {
    if (result._tag !== "Failure" || coordinatorCalls !== 0 || posts !== 1)
      return yield* failed();
    return;
  }
  if (!receive) yield* drained.pipe(Effect.timeout("10 seconds"));
  if (result._tag === "Failure") return yield* result.failure;
});

const exit = await Effect.runPromiseExit(rehearsal);
if (exit._tag === "Failure") process.exitCode = 1;
