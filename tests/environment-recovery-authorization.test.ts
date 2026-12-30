import { expect, test } from "bun:test";

import { Cause, Clock, Effect, Fiber, Latch, Scheduler } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { verifier } from "../src/hosts/access.ts";
import { guardRecovery } from "../src/hosts/environment-binding.ts";
import { readerCancellation } from "../src/hosts/environment-clock.ts";
import { recoveryReader } from "../src/hosts/environment-contract.ts";
import { gatewayHandler } from "../src/hosts/gateway.ts";
import { environmentSite } from "./environment-client-fixture.ts";
import { heldWindow } from "./held-gateway-fixture.ts";
import { owner, signingKeys } from "./site-fixture.ts";

test("a second admission retains observation of a shared signal", () => {
  const caller = new AbortController();
  return Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const first = window.observeAbort(caller.signal);
    const second = window.observeAbort(caller.signal);
    expect(first(() => true)).toBe(true);
    expect(first(() => true)).toBe(false);
    expect(window.active()).toBe(true);
    caller.abort();
    expect(window.active()).toBe(false);
    expect(second(() => true)).toBe(false);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise);
});

test.each(["closed", "aborted", "refused"])(
  "final observation refuses a request (%s)",
  (fault) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const finish = window.observeAbort(caller.signal);
      if (fault === "closed") window.close();
      if (fault === "aborted") caller.abort();
      expect(finish(() => fault !== "refused")).toBe(false);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise);
  },
);

test("recursive finish cannot drop observation from the original decision", () => {
  const caller = new AbortController();
  return Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const finish = window.observeAbort(caller.signal);
    let sibling = false;
    let nested = false;
    const admitted = finish(() => {
      nested = finish(() => true);
      caller.abort();
      sibling = window.active();
      return true;
    });
    expect(nested).toBe(false);
    expect(sibling).toBe(false);
    expect(admitted).toBe(false);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise);
});

test("authority and eligibility predicates cannot deliver a nested reply", () =>
  Effect.gen(function* () {
    let attempt = () => false;
    let sibling = false;
    const window = heldWindow(yield* Clock.Clock, () => {
      sibling ||= attempt();
      return true;
    });
    attempt = window.active;
    expect(
      window.active(() => {
        sibling ||= attempt();
        return true;
      }),
    ).toBe(true);
    expect(sibling).toBe(false);
  }).pipe(Effect.runPromise));

test.each(["close", "revocation", "expiry"])(
  "closing the window releases abort observations (%s)",
  (fault) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      let elapsed = 0n;
      let allowed = true;
      const window = heldWindow(
        {
          currentTimeMillisUnsafe: () => wall,
          monotonicTimeNanosUnsafe: () => elapsed,
        },
        () => allowed,
      );
      const finish = window.observeAbort(
        new Request("https://example.org").signal,
      );
      let checked = false;
      if (fault === "close") window.close();
      if (fault === "revocation") allowed = false;
      if (fault === "expiry") elapsed = 31_000_000_000n;
      expect(window.active()).toBe(false);
      expect(
        finish(() => {
          checked = true;
          return true;
        }),
      ).toBe(false);
      expect(checked).toBe(false);
    }).pipe(Effect.runPromise),
);

test("an independent nested finish refuses both decisions", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const source = new Request("https://example.org").signal;
    const first = window.observeAbort(source);
    const second = window.observeAbort(source);
    let nested = false;
    const admitted = first(() => {
      nested = second(() => true);
      return true;
    });
    expect(nested).toBe(false);
    expect(admitted).toBe(false);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise));

test.each([9_999_999_999n, 10_000_000_000n])(
  "the gateway deadline includes the final observation at %s ns",
  (elapsed) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      let tick = 0n;
      const window = heldWindow({
        currentTimeMillisUnsafe: () => wall,
        monotonicTimeNanosUnsafe: () => tick,
      });
      let sibling = false;
      let checked = false;
      const result = yield* guardRecovery(
        new Request("https://example.org/p/mcp"),
        {
          ...window,
          observeAbort(source) {
            const finish = window.observeAbort(source);
            return (check) => {
              checked = true;
              tick = elapsed;
              sibling = window.active();
              return finish(check);
            };
          },
        },
        Effect.succeed(Response.json({})),
      ).pipe(Effect.result);
      const timely = elapsed < 10_000_000_000n;
      expect(checked).toBe(true);
      expect(sibling).toBe(timely);
      expect(result._tag === "Success").toBe(timely);
      expect(window.active()).toBe(timely);
    }).pipe(Effect.runPromise),
);

test("suspension before gateway handoff cannot outlive the request deadline", () =>
  Effect.gen(function* () {
    const wall = yield* Clock.currentTimeMillis;
    let tick = 0n;
    const window = heldWindow({
      currentTimeMillisUnsafe: () => wall,
      monotonicTimeNanosUnsafe: () => tick,
    });
    let prepared = false;
    let delayed = false;
    let sibling = false;
    const reader = yield* Effect.fiber;
    const scheduler = new Scheduler.MixedScheduler();
    scheduler.shouldYield = (running) => {
      if (running !== reader || !prepared || delayed) return false;
      delayed = true;
      tick = 10_000_000_000n;
      sibling = window.active();
      return true;
    };
    const result = yield* guardRecovery(
      new Request("https://example.org/p/mcp"),
      window,
      Effect.sync(() => {
        prepared = true;
        return Response.json({});
      }),
    ).pipe(
      Effect.provideService(Scheduler.Scheduler, scheduler),
      Effect.result,
    );
    expect(delayed).toBe(true);
    expect(sibling).toBe(false);
    expect(result._tag).toBe("Failure");
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise));

test.each([true, false])(
  "interruption during gateway admission closes the window (masked %s)",
  (masked) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      let checked = false;
      let finished = false;
      let scheduled = false;
      let sibling: Response | undefined;
      const queued = Response.json({});
      const task = yield* Effect.gen(function* () {
        const reader = yield* Effect.fiber;
        const scheduler = new Scheduler.MixedScheduler();
        scheduler.shouldYield = (running) => {
          if (running !== reader || !finished || scheduled) return false;
          scheduled = true;
          if (window.active()) sibling = queued;
          return true;
        };
        const run = guardRecovery(
          new Request("https://example.org/p/mcp"),
          {
            ...window,
            observeAbort(source) {
              const finish = window.observeAbort(source);
              return (check) => {
                const accepted = finish(() => {
                  checked = true;
                  reader.interruptUnsafe();
                  if (window.active()) sibling = queued;
                  return check();
                });
                finished = true;
                return accepted;
              };
            },
          },
          Effect.succeed(Response.json({})),
        );
        return yield* (masked ? Effect.uninterruptible(run) : run).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
        );
      }).pipe(Effect.forkChild);
      const result = yield* Fiber.await(task);
      expect(checked).toBe(true);
      expect(scheduled).toBe(true);
      expect(sibling).toBeUndefined();
      expect(
        result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
      ).toBe(true);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test("gateway delivery keeps a sibling blocked during final abort observation", () => {
  const caller = new AbortController();
  const input = new Request("https://example.org/p/mcp", {
    signal: caller.signal,
  });
  return Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    let sibling = false;
    input.signal.addEventListener(
      "abort",
      (event) => {
        event.stopImmediatePropagation();
        sibling = window.active();
      },
      { once: true },
    );
    const result = yield* guardRecovery(
      input,
      {
        ...window,
        observeAbort(source) {
          const release = window.observeAbort(source);
          return (check) => {
            const admitted = release(() => {
              caller.abort();
              return check();
            });
            // Expose an unobserved interval if release drops the source
            // instead of running the final check while still observed.
            if (!input.signal.aborted) caller.abort();
            return admitted;
          };
        },
      },
      Effect.succeed(Response.json({})),
    ).pipe(Effect.result);
    expect(input.signal.aborted).toBe(true);
    expect(sibling).toBe(false);
    expect(
      result._tag === "Failure" &&
        result.failure instanceof Response &&
        result.failure.status,
    ).toBe(503);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise);
});

test.each([
  "abort",
  "synchronous abort",
  "abort then deadline",
  "masked interrupt",
  "suppressed abort",
  "interrupt",
  "deadline",
  "shared lookup",
])(
  "held authorization cancels unread input while joining signing-key lookup (%s)",
  (fault) => {
    const caller = new AbortController();
    const keys = Promise.withResolvers<Response>();
    const finish = Promise.withResolvers<void>();
    const response = Response.json(signingKeys);
    const releaseKeys = () => keys.resolve(response);
    return Effect.gen(function* () {
      yield* TestClock.setTime(
        yield* TestClock.withLive(Clock.currentTimeMillis),
      );
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const waiting = yield* Latch.make();
      let lookups = 0;
      const run = gatewayHandler(
        verifier({
          [customFetch]: () => {
            lookups++;
            if (fault === "synchronous abort") caller.abort();
            waiting.openUnsafe();
            return keys.promise;
          },
        }),
      );
      const headers = {
        "Cf-Access-Jwt-Assertion": owner,
        "Content-Type": "application/json",
      };
      let cancellations = 0;
      let closed = false;
      let pulls = 0;
      const incoming = new Request("https://example.org/p/mcp", {
        method: "POST",
        headers,
        signal: caller.signal,
        body: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.close();
            },
            cancel() {
              cancellations++;
              closed = !window.active();
              waiting.openUnsafe();
              return finish.promise;
            },
          },
          { highWaterMark: 0 },
        ),
      });
      let sibling = false;
      if (fault === "suppressed abort")
        incoming.signal.addEventListener(
          "abort",
          (event) => {
            event.stopImmediatePropagation();
            sibling = window.active();
          },
          { once: true },
        );
      const request = run(incoming, bindings);
      const pending = yield* (
        fault === "masked interrupt" ? Effect.uninterruptible(request) : request
      ).pipe(Effect.ensuring(waiting.open), Effect.forkChild);
      yield* waiting.await;
      const ordinary =
        fault === "shared lookup"
          ? yield* run(
              new Request("https://example.org/p/identity", { headers }),
              environmentSite().bindings,
            ).pipe(Effect.forkChild)
          : undefined;
      if (ordinary) yield* TestClock.adjust("0 millis");
      if (
        fault === "abort" ||
        fault === "suppressed abort" ||
        fault === "abort then deadline" ||
        ordinary
      )
        caller.abort();
      if (fault.endsWith("interrupt"))
        yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
      const immediate = !window.active();
      yield* TestClock.adjust(fault === "deadline" ? "10 seconds" : "0 millis");
      const early = cancellations;
      if (fault === "abort then deadline")
        yield* TestClock.adjust("10 seconds");
      const joined = pending.pollUnsafe() === undefined;
      // Exercise both possible completion orders before inspecting the result.
      if (ordinary) releaseKeys();
      else finish.resolve();
      const status = ordinary
        ? (yield* Fiber.join(ordinary)).status
        : undefined;
      yield* TestClock.adjust("0 millis");
      const stillJoining = pending.pollUnsafe() === undefined;
      if (!ordinary) releaseKeys();
      else finish.resolve();
      const result = yield* Fiber.await(pending);
      expect(sibling).toBe(false);
      if (caller.signal.aborted) expect(immediate).toBe(true);
      expect(early).toBe(1);
      expect(closed).toBe(true);
      expect(cancellations).toBe(1);
      expect(pulls).toBe(0);
      expect(joined).toBe(true);
      expect(stillJoining).toBe(true);
      if (fault.endsWith("interrupt"))
        expect(
          result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
        ).toBe(true);
      else expect(result._tag === "Success" && result.value.status).toBe(503);
      expect(inputs).toEqual([]);
      expect(window.active()).toBe(false);
      expect(lookups).toBe(1);
      if (ordinary) expect(status).toBe(200);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          releaseKeys();
          finish.resolve();
        }),
      ),
      Effect.provide(TestClock.layer()),
      Effect.runPromise,
    );
  },
);

test.each([true, false])(
  "a queued sibling sees gateway cancellation before admission (masked %s)",
  (masked) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const request = new Request("https://example.org/p/mcp");
      let prepared = false;
      let finishing = false;
      let before: boolean | undefined;
      let after: boolean | undefined;
      const task = yield* Effect.gen(function* () {
        const reader = yield* Effect.fiber;
        const scheduler = new Scheduler.MixedScheduler();
        scheduler.shouldYield = (running) => {
          if (
            running !== reader ||
            !prepared ||
            finishing ||
            before !== undefined
          )
            return false;
          before = window.active();
          reader.interruptUnsafe();
          after = window.active();
          return true;
        };
        const run = guardRecovery(
          request,
          {
            ...window,
            observeAbort(source) {
              const finish = window.observeAbort(source);
              return (check) => {
                finishing = true;
                return finish(check);
              };
            },
          },
          Effect.sync(() => {
            prepared = true;
            return Response.json({});
          }),
        );
        return yield* (masked ? Effect.uninterruptible(run) : run).pipe(
          Effect.provideService(Scheduler.Scheduler, scheduler),
        );
      }).pipe(Effect.forkChild);
      const result = yield* Fiber.await(task);
      expect(before).toBe(true);
      expect(after).toBe(false);
      expect(request.signal.aborted).toBe(false);
      expect(
        result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
      ).toBe(true);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each(["missing", "accessor"])(
  "an incompatible reader cancellation field closes recovery (%s)",
  (shape) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      let accessed = false;
      const reader = new Proxy(yield* Effect.fiber, {
        getOwnPropertyDescriptor(target, key) {
          if (key !== "_interruptedCause")
            return Reflect.getOwnPropertyDescriptor(target, key);
          if (shape === "missing") return undefined;
          return {
            configurable: true,
            get() {
              accessed = true;
              return undefined;
            },
          };
        },
      });
      const finish = window.observeAbort(
        readerCancellation(
          new Request("https://example.org/p/mcp").signal,
          reader,
        ),
      );
      expect(window.active()).toBe(false);
      expect(finish(() => true)).toBe(false);
      expect(accessed).toBe(false);
    }).pipe(Effect.runPromise),
);
