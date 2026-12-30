import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";

import { Cause, Clock, Effect, Fiber, Latch, Scheduler } from "effect";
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
  "suppressed lookup abort",
  "guarded suppressed lookup abort",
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
    "suppressed lookup abort",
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
    let observed = false;
    let sibling = false;
    if (fault.includes("suppressed"))
      input.signal.addEventListener(
        "abort",
        (event) => {
          event.stopImmediatePropagation();
          observed = true;
          sibling = guarded && window.active();
        },
        { once: true },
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
    expect(observed).toBe(fault.includes("suppressed"));
    expect(sibling).toBe(false);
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
      let observed = 0;
      const probe = () => {
        if (caller.signal.aborted) return;
        eligible = window.active() && observed === 1;
        caller.abort();
        if (window.active()) delivered = queued;
      };
      // Attempt delivery at each transition while the signed reader
      // changes its own subscriptions.
      const boundary = () => {
        if (phase === "before dispatch" && input.bodyUsed && !sent) probe();
        if (phase === "after headers" && sent) probe();
      };
      const before = getEventListeners(input.signal, "abort");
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
        observeAbort(source) {
          const release = window.observeAbort(source);
          observed++;
          return (check) => {
            observed--;
            return release(check);
          };
        },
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
      expect(observed).toBe(0);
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

test.each(["interrupt", "standalone abort", "guarded abort"])(
  "a masked header wait signals the transport and joins late cleanup (%s)",
  (mode) => {
    const caller = new AbortController();
    const standalone = mode === "standalone abort";
    const headers = Promise.withResolvers<WorkerdResponse>();
    const finish = Promise.withResolvers<void>();
    return Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const waiting = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const stopped = yield* Latch.make();
      const input = new Request(url, {
        method: "POST",
        body: "{}",
        signal: caller.signal,
      });
      if (mode !== "interrupt")
        input.signal.addEventListener("abort", (event) =>
          event.stopImmediatePropagation(),
        );
      const before = getEventListeners(input.signal, "abort");
      let aborted = false;
      let cancelled = false;
      const signed = coordinatorRequest(
        Effect.succeed((_scope, _url, init) => {
          init.signal.addEventListener(
            "abort",
            () => {
              aborted = standalone || !window.active();
              stopped.openUnsafe();
            },
            { once: true },
          );
          waiting.openUnsafe();
          return headers.promise;
        }),
      );
      const pending = yield* signed(
        scope,
        input,
        standalone
          ? undefined
          : {
              ...window,
              current: () => true,
            },
      ).pipe(
        Effect.uninterruptible,
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      const during = getEventListeners(input.signal, "abort").length;
      if (mode === "interrupt")
        yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
      else caller.abort();
      yield* stopped.await.pipe(Effect.timeoutOption("1 second"));
      const revoked = aborted && (standalone || !window.active());
      const reply = unreadReply(() => {
        cancelled = standalone || !window.active();
        cancelling.openUnsafe();
        return finish.promise;
      });
      headers.resolve(reply);
      const seen = yield* cancelling.await.pipe(
        Effect.timeoutOption("1 second"),
      );
      const joined = pending.pollUnsafe() === undefined;
      finish.resolve();
      const outcome = yield* Fiber.await(pending);
      expect(revoked).toBe(true);
      expect(during).toBe(before.length);
      expect(getEventListeners(input.signal, "abort")).toEqual(before);
      expect(input.signal.aborted).toBe(mode !== "interrupt");
      expect(seen._tag).toBe("Some");
      expect(cancelled).toBe(true);
      expect(joined).toBe(true);
      if (mode === "interrupt")
        expect(
          outcome._tag === "Failure" && Cause.hasInterruptsOnly(outcome.cause),
        ).toBe(true);
      else expect(outcome._tag === "Success" && outcome.value.status).toBe(503);
    }).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          finish.resolve();
          headers.resolve(new WorkerdResponse(null, { status: 503 }));
        }),
      ),
      Effect.runPromise,
    );
  },
);

test("a pending interruption under the caller mask still cancels unread signed input", () =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    let cancelled = false;
    const input = new Request(url, {
      method: "POST",
      body: new ReadableStream<Uint8Array>(
        {
          cancel() {
            cancelled = !window.active();
          },
        },
        { highWaterMark: 0 },
      ),
    });
    const signed = coordinatorRequest(Effect.die("unexpected lookup"));
    const task = yield* Effect.gen(function* () {
      const adapter = yield* Effect.fiber;
      adapter.interruptUnsafe();
      return yield* signed(scope, input, { ...window, current: () => true });
    }).pipe(Effect.uninterruptible, Effect.forkChild);
    const result = yield* Fiber.await(task);
    expect(
      result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
    ).toBe(true);
    expect(cancelled).toBe(true);
  }).pipe(Effect.runPromise));

test.each([
  "interrupt",
  "masked interrupt",
  "exit interrupt",
  "masked exit interrupt",
  "authority defect",
  "release defect",
])("the signed adapter closes on a final admission %s", (fault) =>
  Effect.gen(function* () {
    const window = heldWindow(yield* Clock.Clock);
    const input = new Request(url, { method: "POST", body: "{}" });
    const signed = coordinatorRequest(
      Effect.succeed(() =>
        Promise.resolve(
          new WorkerdResponse("{}", {
            headers: {
              "Content-Type": "application/json",
              "Cache-Control": "no-store",
            },
          }),
        ),
      ),
    );
    const atExit = fault.includes("exit interrupt");
    let final = false;
    let checked = false;
    let finished = false;
    let scheduled = false;
    let callerOwns = false;
    let ownedAtYield = false;
    let restored = false;
    let delivered = false;
    let sibling: Response | undefined;
    const queued = Response.json(heldGateway);
    const task = yield* Effect.gen(function* () {
      const adapter = yield* Effect.fiber;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = (running) => {
        if (running !== adapter || !finished || scheduled) return false;
        scheduled = true;
        ownedAtYield = callerOwns;
        if (atExit) adapter.interruptUnsafe();
        // A yield before ownership transfer would expose a queued reply
        // inside the adapter. After transfer the host owns refusal.
        if (!callerOwns && window.active()) sibling = queued;
        return true;
      };
      const read = signed(scope, input, {
        ...window,
        observeAbort(source) {
          const finish = window.observeAbort(source);
          return (check) => {
            final = true;
            try {
              if (fault === "release defect")
                throw new Error("private diagnostic");
              return finish(check);
            } finally {
              finished = true;
            }
          };
        },
        current() {
          if (final) {
            checked = true;
            if (fault === "authority defect")
              throw new Error("private diagnostic");
            if (!atExit) {
              adapter.interruptUnsafe();
              if (window.active()) sibling = queued;
            }
          }
          return true;
        },
      });
      const receive = read.pipe(
        Effect.flatMap((reply) => {
          callerOwns = reply.status === 200;
          // Force a scheduler boundary before the host attempts delivery.
          return Effect.interruptible(
            Effect.sync(() => {
              delivered = window.active();
              return reply;
            }),
          );
        }),
      );
      return yield* (
        fault.startsWith("masked") ? Effect.uninterruptible(receive) : receive
      ).pipe(
        Effect.onExit(() =>
          Effect.sync(() => {
            restored = !adapter.getRef(Scheduler.PreventSchedulerYield);
          }),
        ),
        Effect.provideService(Scheduler.Scheduler, scheduler),
        Effect.onError(() =>
          callerOwns ? Effect.sync(window.close) : Effect.void,
        ),
      );
    }).pipe(Effect.forkChild);
    const result = yield* Fiber.await(task);
    expect(final).toBe(true);
    expect(checked).toBe(fault !== "release defect");
    expect(scheduled).toBe(true);
    expect(restored).toBe(true);
    expect(ownedAtYield).toBe(atExit);
    expect(callerOwns).toBe(atExit);
    expect(delivered).toBe(false);
    expect(sibling).toBeUndefined();
    expect(input.signal.aborted).toBe(false);
    if (fault.endsWith("defect"))
      expect(result._tag === "Failure" && Cause.squash(result.cause)).toEqual(
        CoordinatorRuntimeError.make({
          phase: "request",
          cause: "Recovery transport unavailable",
        }),
      );
    else
      expect(
        result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
      ).toBe(true);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise),
);

test.each([true, false])(
  "concurrent signed replies share admission and preserve caller scheduling (prevent yield %s)",
  (prevent) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const scheduler = new Scheduler.MixedScheduler();
      let checked = 0;
      let received = 0;
      let gap = false;
      let yielded = false;
      scheduler.shouldYield = () => {
        if (!checked || yielded) return false;
        gap = checked !== received;
        yielded = true;
        return true;
      };
      const signed = coordinatorRequest(
        Effect.succeed(() =>
          Promise.resolve(
            new WorkerdResponse("{}", {
              headers: {
                "Content-Type": "application/json",
                "Cache-Control": "no-store",
              },
            }),
          ),
        ),
      );
      const read = Effect.gen(function* () {
        const owner = yield* Effect.fiber;
        return yield* signed(
          scope,
          new Request(url, { method: "POST", body: "{}" }),
          {
            ...window,
            current: () => true,
            observeAbort(source) {
              const finish = window.observeAbort(source);
              return (check) => {
                const admitted = finish(check);
                checked++;
                return admitted;
              };
            },
          },
        ).pipe(
          Effect.flatMap((reply) => {
            received++;
            const restored =
              owner.getRef(Scheduler.PreventSchedulerYield) === prevent;
            return Effect.sync(() => restored && reply.status === 200);
          }),
        );
      });
      const outcomes = yield* Effect.all([read, read], { concurrency: 2 }).pipe(
        Effect.provideService(Scheduler.Scheduler, scheduler),
        Effect.provideService(Scheduler.PreventSchedulerYield, prevent),
      );
      expect(outcomes).toEqual([true, true]);
      expect(checked).toBe(2);
      expect(yielded).toBe(!prevent);
      expect(gap).toBe(false);
      expect(window.active()).toBe(true);
    }).pipe(Effect.runPromise),
);

test.each([
  "control",
  "standalone abort",
  "guarded abort",
  "abort during release",
  "abort on recheck",
  "rebound during detach",
  "rebound",
  "expired",
])(
  "final status delivery samples live admission after the reader joins (%s)",
  (mode) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      let paused = 0n;
      const window = heldWindow({
        currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
        monotonicTimeNanosUnsafe: () =>
          clock.monotonicTimeNanosUnsafe() + paused,
      });
      const standalone = mode === "standalone abort";
      const input = new Request(url, {
        method: "POST",
        body: "{}",
        signal: caller.signal,
      });
      let sent = false;
      let joined = false;
      let delivered = false;
      let bound = true;
      let detaching = false;
      let sibling = false;
      input.signal.addEventListener(
        "abort",
        (event) => {
          event.stopImmediatePropagation();
          sibling = !standalone && window.active();
        },
        { once: true },
      );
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
      const adapter = yield* Effect.fiber;
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = (running) => {
        // The signed reader runs in operatorGuard's child. Resume the
        // adapter with a stale reply after that child has returned.
        if (running !== adapter || !sent || joined || delivered) return false;
        joined = true;
        if (mode.endsWith("abort")) caller.abort();
        if (mode === "rebound") bound = false;
        if (mode === "expired") paused = 31_000_000_000n;
        return true;
      };
      const reply = yield* signed(
        scope,
        input,
        standalone
          ? undefined
          : {
              ...window,
              observeAbort: (source) => {
                const release = window.observeAbort(source);
                return (check) => {
                  detaching = true;
                  if (mode === "rebound during detach") bound = false;
                  const admitted = release(() => {
                    if (mode === "abort during release") caller.abort();
                    return check();
                  });
                  // An earlier source listener tries a sibling as soon as
                  // observation ends, if admission hasn't run yet.
                  if (mode === "abort during release" && !input.signal.aborted)
                    caller.abort();
                  return admitted;
                };
              },
              current: () => {
                if (detaching && mode === "abort on recheck") caller.abort();
                return bound;
              },
            },
      ).pipe(
        Effect.tap(() =>
          Effect.sync(() => {
            delivered = true;
          }),
        ),
        Effect.provideService(Scheduler.Scheduler, scheduler),
      );
      expect(joined).toBe(true);
      expect(sibling).toBe(false);
      expect(reply.status).toBe(mode === "control" ? 200 : 503);
      if (mode !== "control") expect(reply.body).toBeNull();
      if (!standalone) expect(window.active()).toBe(mode === "control");
    }).pipe(Effect.runPromise);
  },
);

// Sweep every adapter turn after dispatch through bracket cleanup. The
// first uninterrupted run must reach the finisher with a successful reply.
test.each([true, false])(
  "a queued sibling sees direct cancellation before signed handoff (masked %s)",
  (masked) =>
    Effect.gen(function* () {
      for (let offset = 0; offset < 100; offset++) {
        const window = heldWindow(yield* Clock.Clock);
        const input = new Request(url, { method: "POST", body: "{}" });
        let sent = false;
        let steps = 0;
        let prior = false;
        let interrupted = false;
        let finishing = false;
        let eligible = false;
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
        const task = yield* Effect.gen(function* () {
          const reader = yield* Effect.fiber;
          const scheduler = new Scheduler.MixedScheduler();
          scheduler.shouldYield = (running) => {
            if (running !== reader || !sent || finishing || interrupted)
              return false;
            if (steps++ < offset) return false;
            prior = window.active();
            interrupted = true;
            reader.interruptUnsafe();
            eligible = window.active();
            return true;
          };
          const read = signed(scope, input, {
            ...window,
            current: () => true,
            observeAbort(source) {
              const finish = window.observeAbort(source);
              return (check) => {
                finishing = true;
                return finish(check);
              };
            },
          });
          return yield* (masked ? Effect.uninterruptible(read) : read).pipe(
            Effect.provideService(Scheduler.Scheduler, scheduler),
          );
        }).pipe(Effect.forkChild);
        const outcome = yield* Fiber.await(task);
        if (!interrupted) {
          expect(offset).toBeGreaterThan(0);
          expect(steps).toBe(offset);
          expect(finishing).toBe(true);
          expect(outcome._tag === "Success" && outcome.value.status).toBe(200);
          expect(window.active()).toBe(true);
          return;
        }
        expect(prior).toBe(true);
        expect(input.signal.aborted).toBe(false);
        expect(eligible).toBe(false);
        expect(
          outcome._tag === "Failure" && Cause.hasInterruptsOnly(outcome.cause),
        ).toBe(true);
        expect(window.active()).toBe(false);
      }
      throw new Error("signed handoff exceeded the scheduler sweep");
    }).pipe(Effect.runPromise),
);
