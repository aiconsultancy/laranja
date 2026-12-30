import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";

import { Cause, Clock, Effect, Fiber, Latch } from "effect";
import { Response as WorkerdResponse } from "miniflare";

import { recoveryReader } from "../../src/hosts/environment-contract.ts";
import { gatewayHandler } from "../../src/hosts/gateway.ts";
import { environmentSite } from "../../tests/environment-client-fixture.ts";
import { heldGateway, heldWindow } from "../../tests/held-gateway-fixture.ts";
import { owner, trackedAccess } from "../../tests/site-fixture.ts";
import { Scope } from "./environment.ts";
import { CoordinatorRuntimeError, coordinatorRequest } from "./runtime.ts";

const scope = Scope.make("studio/welcome/production");
const url = "https://coordinator.test/_recovery-status";

for (const profile of ["gateway", "signed", "standalone"]) {
  test.each([
    "url",
    "invalid URL",
    "method",
    "wrong method",
    "headers",
    "signal",
    "body",
    "bodyUsed",
  ])(
    profile +
      " refuses bad metadata before consuming input and joins cancellation (%s)",
    (fault) =>
      Effect.gen(function* () {
        const window = heldWindow(yield* Clock.Clock);
        const waiting = yield* Latch.make();
        const finish = Promise.withResolvers<void>();
        let cancelled = 0;
        let pulls = 0;
        let closed = false;
        let forwarded = 0;
        const standalone = profile === "standalone";
        const fail = (): never => {
          throw new Error("private diagnostic");
        };
        class Input extends Request {
          override get url() {
            if (fault === "url") return fail();
            if (fault === "invalid URL") return ":";
            return super.url;
          }
        }
        const input = new Input(
          profile === "gateway" ? "https://example.org/p/mcp" : url,
          {
            method: fault === "wrong method" ? "PUT" : "POST",
            headers: {
              "Content-Type": "application/json",
              "Cf-Access-Jwt-Assertion": owner,
            },
            body: new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  pulls++;
                  controller.close();
                },
                cancel() {
                  cancelled++;
                  closed = !window.active();
                  waiting.openUnsafe();
                  return finish.promise;
                },
              },
              { highWaterMark: 0 },
            ),
          },
        );
        if (["method", "headers", "signal", "body", "bodyUsed"].includes(fault))
          Object.defineProperty(input, fault, { get: fail });
        const { bindings, inputs } = environmentSite();
        Object.assign(bindings, { [recoveryReader]: window });
        const signed = coordinatorRequest(
          Effect.succeed(() => {
            forwarded++;
            return Promise.resolve(new WorkerdResponse(null, { status: 403 }));
          }),
        );
        const action =
          profile === "gateway"
            ? gatewayHandler(trackedAccess)(input, bindings).pipe(
                Effect.map(
                  (response) =>
                    response.status >= 400 && response.body === null,
                ),
              )
            : signed(
                scope,
                input,
                standalone ? undefined : { ...window, current: () => true },
              ).pipe(
                Effect.match({
                  onFailure: (failure) =>
                    failure.phase === "request" &&
                    !String(failure.cause).includes("private diagnostic"),
                  onSuccess: () => false,
                }),
              );
        const pending = yield* action.pipe(
          Effect.ensuring(waiting.open),
          Effect.forkChild,
        );
        yield* waiting.await;
        yield* Effect.yieldNow;
        const joined = pending.pollUnsafe() === undefined;
        finish.resolve();
        const result = yield* Fiber.await(pending);
        if (!standalone) expect(closed).toBe(true);
        expect(joined).toBe(true);
        expect(cancelled).toBe(1);
        expect(pulls).toBe(0);
        expect(result._tag === "Success" && result.value).toBe(true);
        expect(forwarded).toBe(0);
        expect(inputs).toEqual([]);
      }).pipe(Effect.runPromise),
  );
}

test.each([
  "lookup failure",
  "already aborted",
  "lookup abort",
  "guarded lookup abort",
  "lookup settles first",
  "lookup interrupt",
  "closed",
  "expired",
  "rebound",
  "current throws",
  "lookup defect",
  "non-status",
])("signed status joins unread input on %s", (fault) => {
  const caller = new AbortController();
  const finish = Promise.withResolvers<void>();
  const lookup = Promise.withResolvers<void>();
  const interrupted = fault === "lookup interrupt";
  const abort =
    fault.endsWith("lookup abort") || fault === "lookup settles first";
  const guarded = ![
    "lookup failure",
    "already aborted",
    "lookup abort",
  ].includes(fault);
  return Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    let elapsed = 0;
    const window = heldWindow({
      currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe() + elapsed,
      monotonicTimeNanosUnsafe: () =>
        clock.monotonicTimeNanosUnsafe() + BigInt(elapsed) * 1_000_000n,
    });
    const waiting = yield* Latch.make();
    const cancelling = yield* Latch.make();
    let pulls = 0;
    let cancelled = 0;
    let closed = false;
    let forwarded = 0;
    let changed = false;
    let acquired = false;
    if (fault === "already aborted") caller.abort();
    const input = new Request(
      fault === "non-status" ? "https://coordinator.test/_other" : url,
      {
        method: "POST",
        signal: caller.signal,
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.close();
            },
            cancel() {
              closed = !window.active();
              cancelled++;
              waiting.openUnsafe();
              cancelling.openUnsafe();
              return finish.promise;
            },
          },
          { highWaterMark: 0 },
        ),
      },
    );
    const current = () => {
      if (changed && fault === "current throws")
        throw new Error("private diagnostic");
      return !changed || fault !== "rebound";
    };
    // The adapter owns the join even if the lookup supplies no interruption mask.
    const transport = Effect.promise(() => {
      acquired = true;
      waiting.openUnsafe();
      return lookup.promise;
    }).pipe(
      Effect.map(() => {
        if (fault === "lookup defect") throw new Error("private diagnostic");
        return () => {
          forwarded++;
          return Promise.resolve(new WorkerdResponse(null, { status: 403 }));
        };
      }),
    );
    const signed = coordinatorRequest(
      fault === "lookup failure"
        ? Effect.fail(
            CoordinatorRuntimeError.make({
              phase: "request",
              cause: "synthetic",
            }),
          )
        : transport,
    );
    const pending = yield* signed(
      scope,
      input,
      guarded ? { ...window, current } : undefined,
    ).pipe(
      Effect.uninterruptible,
      Effect.result,
      Effect.ensuring(waiting.open),
      Effect.forkChild,
    );
    yield* waiting.await;
    changed = true;
    if (fault === "expired") elapsed = 31_000;
    if (fault === "closed") window.close();
    if (interrupted) yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
    else if (abort) caller.abort();
    else lookup.resolve();
    const seen = yield* cancelling.await.pipe(Effect.timeoutOption("1 second"));
    const joined = pending.pollUnsafe() === undefined;
    if (fault === "lookup settles first") lookup.resolve();
    else finish.resolve();
    if (abort || interrupted) yield* Effect.sleep("1 millis");
    const stillJoining = pending.pollUnsafe() === undefined;
    lookup.resolve();
    finish.resolve();
    const result = yield* Fiber.await(pending);
    expect(seen._tag).toBe("Some");
    expect(joined).toBe(true);
    if (guarded) expect(closed).toBe(true);
    if (abort || interrupted) expect(stillJoining).toBe(true);
    if (fault === "non-status" || fault === "already aborted")
      expect(acquired).toBe(false);
    expect(cancelled).toBe(1);
    expect(pulls).toBe(0);
    if (interrupted) {
      expect(
        result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
      ).toBe(true);
      expect(caller.signal.aborted).toBe(false);
    } else {
      expect(
        result._tag === "Success" &&
          result.value._tag === "Failure" &&
          result.value.failure.cause,
      ).toBe(
        fault === "lookup failure" || fault === "lookup defect"
          ? "Recovery transport unavailable"
          : "Recovery input unavailable",
      );
    }
    expect(forwarded).toBe(0);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        finish.resolve();
        lookup.resolve();
      }),
    ),
    Effect.runPromise,
  );
});

test("inaccessible native request metadata preserves the redacted refusal", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const input = new Proxy(new Request(url, { method: "POST" }), {
      get() {
        throw new Error("private diagnostic");
      },
    });
    const signed = coordinatorRequest(Effect.die("unexpected lookup"));
    const result = yield* signed(scope, input, {
      ...window,
      current: () => true,
    }).pipe(Effect.flip);
    expect(window.active()).toBe(false);
    expect(result.phase).toBe("request");
    expect(String(result.cause)).not.toContain("private diagnostic");
  }).pipe(Effect.runPromise));

test("a standalone status probe requires a request body before transport lookup", () =>
  Effect.gen(function* () {
    let acquired = false;
    const signed = coordinatorRequest(
      Effect.sync(() => {
        acquired = true;
        return () =>
          Promise.resolve(new WorkerdResponse(null, { status: 403 }));
      }),
    );
    const result = yield* signed(
      scope,
      new Request(url, { method: "POST" }),
    ).pipe(Effect.result);
    expect(result._tag).toBe("Failure");
    expect(acquired).toBe(false);
  }).pipe(Effect.runPromise));

function unreadReply(cancel: () => Promise<void>) {
  const reply = new WorkerdResponse(null, {
    headers: {
      "Content-Type": "application/json",
      "Cache-Control": "no-store",
    },
  });
  Object.defineProperty(reply, "body", {
    value: new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          controller.close();
        },
        cancel,
      },
      { highWaterMark: 0 },
    ),
  });
  return reply;
}

test.each(["classification", "before dispatch", "after headers"])(
  "abort withholds a queued sibling throughout the signed handoff (%s)",
  (phase) => {
    const caller = new AbortController();
    const finish = Promise.withResolvers<void>();
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const queued = Response.json(heldGateway);
      const input = new Request(url, {
        method: "POST",
        body: "{}",
        signal: caller.signal,
      });
      const waiting = yield* Latch.make();
      let sent = false;
      let eligible = false;
      let delivered: Response | undefined;
      let cancelled = false;
      const probe = () => {
        if (caller.signal.aborted) return;
        eligible = window.active();
        caller.abort();
        if (window.active()) delivered = queued;
      };
      // At a phase change, try delivery immediately after detachment. With
      // continuous coverage the next admission check exercises the same edge.
      const boundary = () => {
        if (phase === "before dispatch" && input.bodyUsed && !sent) probe();
        if (phase === "after headers" && sent) probe();
      };
      const before = getEventListeners(input.signal, "abort");
      let removals = 0;
      const remove = input.signal.removeEventListener.bind(input.signal);
      Object.defineProperty(input.signal, "removeEventListener", {
        value: (...args: Parameters<AbortSignal["removeEventListener"]>) => {
          removals++;
          remove(...args);
          boundary();
        },
      });
      if (phase === "classification")
        Object.defineProperty(input, "url", {
          get() {
            probe();
            return url;
          },
        });
      const signed = coordinatorRequest(
        Effect.succeed(() => {
          sent = true;
          const reply = unreadReply(() => {
            cancelled = !window.active();
            waiting.openUnsafe();
            return finish.promise;
          });
          return Promise.resolve(reply);
        }),
      );
      const pending = yield* signed(scope, input, {
        ...window,
        current() {
          boundary();
          return true;
        },
      }).pipe(
        Effect.uninterruptible,
        Effect.result,
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      const joining = pending.pollUnsafe() === undefined;
      finish.resolve();
      const result = yield* Fiber.join(pending);
      expect(eligible).toBe(true);
      expect(delivered).toBeUndefined();
      expect(removals).toBe(1);
      expect(getEventListeners(input.signal, "abort")).toEqual(before);
      expect(window.active()).toBe(false);
      expect(sent).toBe(phase === "after headers");
      if (sent) {
        expect(cancelled).toBe(true);
        expect(joining).toBe(true);
        expect(result._tag === "Success" && result.success.status).toBe(503);
      } else {
        expect(result._tag === "Failure" && result.failure.cause).toBe(
          "Recovery input unavailable",
        );
      }
    }).pipe(
      Effect.ensuring(Effect.sync(() => finish.resolve())),
      Effect.runPromise,
    );
  },
);

test("a private authority failure after dispatch cannot imply a local input refusal", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    let sent = false;
    const signed = coordinatorRequest(
      Effect.succeed(() => {
        sent = true;
        return Promise.resolve(
          new WorkerdResponse("{}", {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          }),
        );
      }),
    );
    const result = yield* signed(
      scope,
      new Request(url, { method: "POST", body: "{}" }),
      {
        ...window,
        current() {
          if (sent) throw new Error("private diagnostic");
          return true;
        },
      },
    ).pipe(Effect.flip);
    expect(sent).toBe(true);
    expect(window.active()).toBe(false);
    expect(result.cause).toBe("Recovery transport unavailable");
  }).pipe(Effect.runPromise));

test("interrupting a masked signed header wait revokes siblings and joins late body cleanup", () => {
  const headers = Promise.withResolvers<WorkerdResponse>();
  const finish = Promise.withResolvers<void>();
  return Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const waiting = yield* Latch.make();
    const cancelling = yield* Latch.make();
    const stopped = yield* Latch.make();
    const input = new Request(url, { method: "POST", body: "{}" });
    const before = getEventListeners(input.signal, "abort");
    let aborted = false;
    let cancelled = false;
    const signed = coordinatorRequest(
      Effect.succeed((_scope, _url, init) => {
        init.signal.addEventListener(
          "abort",
          () => {
            aborted = !window.active();
            stopped.openUnsafe();
          },
          { once: true },
        );
        waiting.openUnsafe();
        return headers.promise;
      }),
    );
    const pending = yield* signed(scope, input, {
      ...window,
      current: () => true,
    }).pipe(
      Effect.uninterruptible,
      Effect.ensuring(waiting.open),
      Effect.forkChild,
    );
    yield* waiting.await;
    const during = getEventListeners(input.signal, "abort").length;
    yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
    yield* stopped.await.pipe(Effect.timeoutOption("1 second"));
    const revoked = aborted && !window.active();
    const reply = unreadReply(() => {
      cancelled = !window.active();
      cancelling.openUnsafe();
      return finish.promise;
    });
    headers.resolve(reply);
    const seen = yield* cancelling.await.pipe(Effect.timeoutOption("1 second"));
    const joined = pending.pollUnsafe() === undefined;
    finish.resolve();
    const outcome = yield* Fiber.await(pending);
    expect(revoked).toBe(true);
    expect(during).toBe(before.length + 1);
    expect(getEventListeners(input.signal, "abort")).toEqual(before);
    expect(input.signal.aborted).toBe(false);
    expect(seen._tag).toBe("Some");
    expect(cancelled).toBe(true);
    expect(joined).toBe(true);
    expect(
      outcome._tag === "Failure" && Cause.hasInterruptsOnly(outcome.cause),
    ).toBe(true);
  }).pipe(
    Effect.ensuring(
      Effect.sync(() => {
        finish.resolve();
        headers.resolve(new WorkerdResponse(null, { status: 503 }));
      }),
    ),
    Effect.runPromise,
  );
});
