import { expect, test } from "bun:test";

import { Cause, Clock, Effect, Fiber, Latch } from "effect";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { verifier } from "../src/hosts/access.ts";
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
    first();
    expect(window.active()).toBe(true);
    caller.abort();
    expect(window.active()).toBe(false);
    second();
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise);
});

test.each([
  "abort",
  "synchronous abort",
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
      const pending = yield* run(incoming, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      const ordinary =
        fault === "shared lookup"
          ? yield* run(
              new Request("https://example.org/p/identity", { headers }),
              environmentSite().bindings,
            ).pipe(Effect.forkChild)
          : undefined;
      if (ordinary) yield* TestClock.adjust("0 millis");
      if (fault === "abort" || fault === "suppressed abort" || ordinary)
        caller.abort();
      if (fault === "interrupt")
        yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
      const immediate = !window.active();
      yield* TestClock.adjust(fault === "deadline" ? "10 seconds" : "0 millis");
      const early = cancellations;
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
      if (fault === "interrupt")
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
