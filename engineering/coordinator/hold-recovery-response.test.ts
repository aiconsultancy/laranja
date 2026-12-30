import { expect, test } from "bun:test";

import { Cause, Clock, Effect, Fiber, Latch } from "effect";
import { Response as WorkerdResponse, fetch as workerdFetch } from "miniflare";

import { environmentBinding } from "../../src/hosts/environment-binding.ts";
import { recoveryReader } from "../../src/hosts/environment-contract.ts";
import { environmentSite } from "../../tests/environment-client-fixture.ts";
import { heldWindow } from "../../tests/held-gateway-fixture.ts";
import { Scope } from "./environment.ts";
import {
  CoordinatorRuntimeError,
  coordinatorRequest,
  recoveryResponse,
} from "./runtime.ts";

const headers = {
  "content-type": "application/json",
  "cache-control": "no-store",
};

test.each(["redirect", "refused", "cache", "type", "overflow", "short"])(
  "the signed status reader closes the window before a stalled cancellation (%s)",
  (fault) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const cancelling = yield* Latch.make();
      const release = Promise.withResolvers<void>();
      let pulls = 0;
      let closed = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            if (fault === "short" && pulls === 1) {
              const chunk = new TextEncoder().encode("{}!");
              Object.defineProperty(chunk, "length", { value: 2 });
              controller.enqueue(chunk);
              return;
            }
            if (fault !== "overflow" || pulls > 2) {
              controller.close();
              return;
            }
            controller.enqueue(new Uint8Array(pulls === 1 ? 16384 : 1));
          },
          cancel() {
            closed = !window.active();
            cancelling.openUnsafe();
            return release.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const reply = new WorkerdResponse(null, {
        status: fault === "refused" ? 409 : 200,
        headers,
      });
      // Keep the stream lazy so a read before checking metadata is observable.
      Object.defineProperties(reply, {
        body: { value: body },
        redirected: { value: fault === "redirect" },
      });
      if (fault === "cache") reply.headers.set("cache-control", "public");
      if (fault === "type")
        reply.headers.set("content-type", "application/json;charset=latin1");
      const reader = yield* recoveryResponse(reply, window).pipe(
        Effect.ensuring(cancelling.open),
        Effect.forkChild,
      );
      yield* cancelling.await;
      const blocked = reader.pollUnsafe() === undefined;
      const queued = window.active();
      release.resolve();
      const refused = yield* Fiber.join(reader);
      expect(pulls).toBe(fault === "overflow" ? 2 : fault === "short" ? 1 : 0);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      expect(queued).toBe(false);
      expect(refused.status).toBe(fault === "refused" ? 409 : 503);
      expect(refused.body).toBeNull();
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test("the signed status reader preserves all 16 KiB including a leading BOM for exact matching", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const bytes = new TextEncoder().encode("\uFEFF" + " ".repeat(16381));
    const reply = new WorkerdResponse(bytes, { headers });
    const checked = yield* recoveryResponse(reply, window);
    expect(checked.status).toBe(200);
    expect(
      new Uint8Array(yield* Effect.promise(() => checked.arrayBuffer())),
    ).toEqual(bytes);
    expect(window.active()).toBe(true);
  }).pipe(Effect.runPromise));

test("interrupting a signed status read closes the window before joining its cancellation", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const started = yield* Latch.make();
    const cancelling = yield* Latch.make();
    const release = Promise.withResolvers<void>();
    let closed = false;
    const body = new ReadableStream<Uint8Array>(
      {
        pull() {
          started.openUnsafe();
        },
        cancel() {
          closed = !window.active();
          cancelling.openUnsafe();
          return release.promise;
        },
      },
      { highWaterMark: 0 },
    );
    const reply = new WorkerdResponse(null, { headers });
    Object.defineProperty(reply, "body", { value: body });
    const reader = yield* recoveryResponse(reply, window).pipe(
      // The signed fixture joins the Workerd fetch under this mask.
      Effect.uninterruptible,
      Effect.forkChild,
    );
    yield* started.await;
    const stopping = yield* Fiber.interrupt(reader).pipe(
      Effect.ensuring(cancelling.open),
      Effect.forkChild,
    );
    yield* cancelling.await;
    const blocked = reader.pollUnsafe() === undefined;
    release.resolve();
    yield* Fiber.join(stopping);
    expect(closed).toBe(true);
    expect(blocked).toBe(true);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise));

test.each(["disturbed", "locked"])(
  "the Workerd adapter rejects a %s status body before rebuilding the reply",
  (state) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("\uFEFF"));
          controller.enqueue(new TextEncoder().encode("{}"));
          controller.close();
        },
      });
      const reply = new WorkerdResponse(body, { headers });
      const reader = body.getReader();
      if (state === "disturbed") {
        yield* Effect.promise(() => reader.read());
        reader.releaseLock();
      }
      expect(reply.bodyUsed).toBe(state === "disturbed");
      expect(body.locked).toBe(state === "locked");
      const refused = yield* recoveryResponse(reply, window);
      if (state === "locked") reader.releaseLock();
      expect(refused.status).toBe(503);
      expect(refused.body).toBeNull();
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each(["closed", "aborted", "rebound"])(
  "the signed adapter rechecks admission after the body read before forwarding (%s)",
  (fault) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const waiting = yield* Latch.make();
      const release = Promise.withResolvers<void>();
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            waiting.openUnsafe();
            return release.promise.then(() => {
              controller.enqueue(new TextEncoder().encode("{}"));
              controller.close();
            });
          },
        },
        { highWaterMark: 0 },
      );
      const input = new Request("https://coordinator.test/_recovery-status", {
        method: "POST",
        headers: { "Cf-Access-Jwt-Assertion": "synthetic" },
        signal: caller.signal,
        body,
      });
      let forwarded = 0;
      let bound = true;
      const request = coordinatorRequest(
        Effect.succeed(() => {
          forwarded++;
          return Promise.resolve(new WorkerdResponse("{}", { headers }));
        }),
      );
      const pending = yield* request(
        Scope.make("studio/welcome/production"),
        input,
        { ...window, current: () => bound },
      ).pipe(
        Effect.uninterruptible,
        Effect.result,
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      if (fault === "aborted") caller.abort();
      else if (fault === "rebound") bound = false;
      else window.close();
      release.resolve();
      const outcome = yield* Fiber.join(pending);
      expect(input.bodyUsed).toBe(true);
      expect(forwarded).toBe(0);
      expect(outcome._tag === "Failure" && outcome.failure.cause).toBe(
        "Recovery input unavailable",
      );
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise);
  },
);

test.each(["abort", "close", "standalone abort"])(
  "late Workerd headers keep the lease through body cancellation even without fiber interruption (%s)",
  (fault) => {
    const standalone = fault === "standalone abort";
    const caller = new AbortController();
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closedBeforeHeaders = false;
      let pulls = 0;
      let closed = false;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.close();
          },
          cancel() {
            closed = standalone || !window.active();
            cancelling.openUnsafe();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const request = coordinatorRequest(
        Effect.succeed(() => {
          if (fault !== "close") caller.abort();
          else window.close();
          closedBeforeHeaders = !window.active();
          const response = new WorkerdResponse(null, { headers });
          Object.defineProperty(response, "body", { value: body });
          return Promise.resolve(response);
        }),
      );
      const pending = yield* request(
        Scope.make("studio/welcome/production"),
        new Request("https://coordinator.test/_recovery-status", {
          method: "POST",
          body: "{}",
          signal: caller.signal,
        }),
        standalone ? undefined : { ...window, current: () => true },
      ).pipe(
        Effect.uninterruptible,
        Effect.ensuring(cancelling.open),
        Effect.forkChild,
      );
      yield* cancelling.await;
      const blocked = pending.pollUnsafe() === undefined;
      finish.resolve();
      const reply = yield* Fiber.join(pending);
      expect(closedBeforeHeaders).toBe(!standalone);
      expect(pulls).toBe(0);
      expect(blocked).toBe(true);
      expect(closed).toBe(true);
      expect(reply.status).toBe(503);
    }).pipe(Effect.runPromise);
  },
);

test.each(["read failure", "cancel rejection"])(
  "a signed status stream with %s after its first chunk refuses cleanly",
  (failure) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      let pulls = 0;
      let cancellations = 0;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (++pulls === 1)
              controller.enqueue(new TextEncoder().encode("{}"));
            else if (failure === "read failure")
              controller.error(new Error("private diagnostic"));
            else controller.enqueue(new Uint8Array(16384));
          },
          cancel() {
            cancellations++;
            return Promise.reject(new Error("private diagnostic"));
          },
        },
        { highWaterMark: 0 },
      );
      const reply = new WorkerdResponse(null, { headers });
      Object.defineProperty(reply, "body", { value: body });
      const result = yield* recoveryResponse(reply, window);
      expect(pulls).toBe(2);
      expect(cancellations).toBe(failure === "cancel rejection" ? 1 : 0);
      expect(window.active()).toBe(false);
      expect(result.status).toBe(503);
      expect(result.body).toBeNull();
    }).pipe(Effect.runPromise),
);

test.each(["closed", "aborted", "rebound", "expired"])(
  "the signed adapter refuses a stalled reply after authority changes (%s)",
  (fault) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      let paused = 0n;
      const window = heldWindow({
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        monotonicTimeNanosUnsafe: () =>
          clock.monotonicTimeNanosUnsafe() + paused,
      });
      let bound = true;
      const waiting = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let cancelled = false;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(new TextEncoder().encode("{}"));
          },
          pull(controller) {
            waiting.openUnsafe();
            return finish.promise.then(() => {
              if (!cancelled) controller.close();
            });
          },
          cancel() {
            cancelled = !window.active();
          },
        },
        { highWaterMark: 0 },
      );
      const reply = new WorkerdResponse(null, { headers });
      Object.defineProperty(reply, "body", { value: body });
      const request = coordinatorRequest(
        Effect.succeed(() => Promise.resolve(reply)),
      );
      const reader = yield* request(
        Scope.make("studio/welcome/production"),
        new Request("https://coordinator.test/_recovery-status", {
          method: "POST",
          body: "{}",
          signal: caller.signal,
        }),
        { ...window, current: () => bound },
      ).pipe(Effect.ensuring(waiting.open), Effect.forkChild);
      yield* waiting.await;
      if (fault === "closed") window.close();
      else if (fault === "expired") paused = 31_000_000_000n;
      else if (fault === "rebound") bound = false;
      else caller.abort();
      finish.resolve();
      const result = yield* Fiber.join(reader);
      expect(result.status).toBe(503);
      expect(result.body).toBeNull();
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise);
  },
);

test.each(["/_environment", "/_recovery-status"])(
  "signed %s refuses a redirect without contacting its destination",
  (path) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      let source = 0;
      let destination = 0;
      const server = yield* Effect.acquireRelease(
        Effect.sync(() =>
          Bun.serve({
            hostname: "127.0.0.1",
            port: 0,
            fetch(request) {
              if (new URL(request.url).pathname === path) {
                if (
                  request.headers.get("Cf-Access-Jwt-Assertion") === "synthetic"
                )
                  source++;
                return Response.redirect(new URL("/other", request.url), 307);
              }
              destination++;
              return new Response("{}", { headers });
            },
          }),
        ),
        (server) => Effect.promise(() => server.stop(true)),
      );
      const input = new Request(new URL(path, server.url), {
        method: "POST",
        body: "{}",
        headers: { "Cf-Access-Jwt-Assertion": "synthetic" },
      });
      const readNamespace = Effect.gen(function* () {
        const { bindings } = environmentSite();
        Object.assign(bindings, { [recoveryReader]: window });
        bindings.ENVIRONMENTS = {
          getByName: () => ({
            fetch(request) {
              const url = new URL(new URL(request.url).pathname, server.url);
              return request
                .arrayBuffer()
                .then((body) =>
                  workerdFetch(url, {
                    method: request.method,
                    headers: Array.from(request.headers.entries()),
                    body,
                    signal: request.signal,
                    redirect: request.redirect,
                  }),
                )
                .then((reply) =>
                  reply.arrayBuffer().then(
                    (body) =>
                      new Response(body, {
                        status: reply.status,
                        headers: Array.from(reply.headers.entries()),
                      }),
                  ),
                );
            },
          }),
        };
        const bound = yield* environmentBinding(bindings, input);
        if (!bound) return yield* Effect.die("Missing recovery binding");
        return yield* Effect.flip(bound.session.get({}));
      });
      const signed = coordinatorRequest(
        Effect.succeed((_scope, url, init) => workerdFetch(url, init)),
      );
      const result = yield* path === "/_environment"
        ? readNamespace
        : signed(Scope.make("studio/welcome/production"), input, {
            ...window,
            current: () => true,
          });
      expect(source).toBe(1);
      expect(destination).toBe(0);
      expect(result.status).toBe(503);
      expect(window.active()).toBe(false);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["lookup", "buffer", "dispatch"])(
  "a signed failure before headers closes the window at the adapter (%s)",
  (fault) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const error = CoordinatorRuntimeError.make({
        phase: "request",
        cause: "synthetic",
      });
      let forwarded = 0;
      const request = coordinatorRequest(
        fault === "lookup"
          ? Effect.fail(error)
          : Effect.succeed(() => {
              forwarded++;
              return Promise.reject(error);
            }),
      );
      const input = new Request("https://coordinator.test/_recovery-status", {
        method: "POST",
        body:
          fault === "buffer"
            ? new ReadableStream<Uint8Array>({
                start(controller) {
                  controller.error(error);
                },
              })
            : "{}",
      });
      const result = yield* request(
        Scope.make("studio/welcome/production"),
        input,
        { ...window, current: () => true },
      ).pipe(Effect.result);
      expect(result._tag).toBe("Failure");
      expect(result._tag === "Failure" && result.failure.cause).toBe(
        fault === "buffer"
          ? "Recovery input unavailable"
          : "Recovery transport unavailable",
      );
      expect(forwarded).toBe(fault === "dispatch" ? 1 : 0);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each([
  "abort",
  "first pull",
  "interrupt",
  "standalone",
  "standalone interrupt",
])(
  "a masked signed request cancels and joins its stalled input (%s)",
  (fault) => {
    const caller = new AbortController();
    const standalone = fault.startsWith("standalone");
    const interrupted = fault.endsWith("interrupt");
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const waiting = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      let forwarded = 0;
      const unblock = Promise.withResolvers<void>();
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            if (fault === "first pull") caller.abort();
            waiting.openUnsafe();
            return unblock.promise.then(() => {
              if (!closed) controller.close();
            });
          },
          cancel() {
            closed = standalone || !window.active();
            waiting.openUnsafe();
            unblock.resolve();
            cancelling.openUnsafe();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const input = new Request("https://coordinator.test/_recovery-status", {
        method: "POST",
        signal: caller.signal,
        body,
      });
      const request = coordinatorRequest(
        Effect.succeed(() => {
          forwarded++;
          return Promise.resolve(new WorkerdResponse("{}", { headers }));
        }),
      );
      const pending = yield* request(
        Scope.make("studio/welcome/production"),
        input,
        standalone ? undefined : { ...window, current: () => true },
      ).pipe(
        Effect.uninterruptible,
        Effect.result,
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      if (interrupted) yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
      else if (fault !== "first pull") caller.abort();
      const immediate = !window.active();
      const seen = yield* cancelling.await.pipe(
        Effect.timeoutOption("1 second"),
      );
      const blocked = pending.pollUnsafe() === undefined;
      // Only a failed cancellation contract needs help to release the producer.
      if (seen._tag === "None") unblock.resolve();
      finish.resolve();
      const outcome = yield* Fiber.await(pending);
      expect(seen._tag).toBe("Some");
      if (!interrupted && !standalone) expect(immediate).toBe(true);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      if (interrupted) {
        expect(
          outcome._tag === "Failure" && Cause.hasInterruptsOnly(outcome.cause),
        ).toBe(true);
        expect(caller.signal.aborted).toBe(false);
      } else
        expect(outcome._tag === "Success" && outcome.value._tag).toBe(
          "Failure",
        );
      expect(forwarded).toBe(0);
    }).pipe(Effect.runPromise);
  },
);

test.each([
  ["standalone", 65536],
  ["guarded", 65536],
  ["standalone", 65537],
  ["guarded", 65537],
  ["standalone", "shared"],
] as const)(
  "signed status input validates fixed bytes and the 64 KiB limit (%s, %s)",
  (mode, size) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const accepted = size === 65536;
      const guarded = mode === "guarded";
      const chunk =
        size === "shared"
          ? new Uint8Array(new SharedArrayBuffer(2))
          : new Uint8Array(size);
      let sent = false;
      let cancelled = false;
      const input = new Request("https://coordinator.test/_recovery-status", {
        method: "POST",
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              if (sent) return controller.close();
              sent = true;
              controller.enqueue(chunk);
            },
            cancel() {
              cancelled = !guarded || !window.active();
            },
          },
          { highWaterMark: 0 },
        ),
      });
      const forwarded: number[] = [];
      const request = coordinatorRequest(
        Effect.succeed((_scope, _url, init) => {
          forwarded.push(init.body?.byteLength ?? 0);
          return Promise.resolve(new WorkerdResponse("{}", { headers }));
        }),
      );
      const result = yield* request(
        Scope.make("studio/welcome/production"),
        input,
        guarded ? { ...window, current: () => true } : undefined,
      ).pipe(Effect.result);
      expect(cancelled).toBe(!accepted);
      expect(forwarded).toEqual(accepted ? [65536] : []);
      expect(result._tag).toBe(accepted ? "Success" : "Failure");
      if (guarded) expect(window.active()).toBe(accepted);
    }).pipe(Effect.runPromise),
);
