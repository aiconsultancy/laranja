import { expect, test } from "bun:test";

import { Cause, Clock, Effect, Exit, Fiber, Latch, Stream } from "effect";
import { TestClock } from "effect/testing";

import { recoveryReader } from "../src/hosts/environment-contract.ts";
import { heldEnvironmentCommand } from "../src/hosts/project-cli.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import {
  client,
  encode,
  gatewayView,
  get,
} from "./environment-stdio-client.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";

test.each([
  ["deadline", "join"],
  ["deadline", "post"],
  ["deadline", "writable"],
  ["interrupt", "join"],
  ["interrupt", "post"],
  ["interrupt", "writable"],
  ["interrupt", "EOF"],
] as const)(
  "a recovery %s withholds a queued CLI reply during blocked %s cleanup",
  (reason, stage) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(now);
        const waiting = yield* Latch.make();
        const cleaning = yield* Latch.make();
        const resume = yield* Latch.make();
        const queued = yield* Latch.make();
        const deliver = yield* Latch.make();
        let open = true;
        const refuse = () => {
          open = false;
        };
        const cleanup = cleaning.open.pipe(Effect.andThen(resume.await));
        const stall = waiting.open.pipe(
          Effect.andThen(Effect.never),
          Effect.ensuring(cleanup),
        );
        const blockedJoin = waiting.open.pipe(Effect.andThen(cleanup));
        const stalls = {
          join: { join: () => blockedJoin },
          post: { beforeReply: stall },
          writable: { capacity: () => stall },
          EOF: {
            input: Stream.unwrap(
              Effect.addFinalizer(() => blockedJoin).pipe(
                Effect.as(Stream.empty),
              ),
            ),
          },
        };
        const window = heldWindow(yield* Clock.Clock);
        const session = yield* client(
          () => gatewayView(get.id, heldGateway),
          false,
          undefined,
          get,
          "retry",
          {
            sharedWindow: window,
            shareRefusal: refuse,
            ...stalls[stage],
          },
        ).pipe(Effect.ensuring(waiting.open), Effect.forkChild);
        yield* waiting.await;
        yield* TestClock.adjust("9999 millis");
        const wasOpen = open;
        const lines: string[] = [];
        const cli = yield* heldEnvironmentCommand(["environment", "get"], {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          current: () => open,
          refuse,
          read: queued.open.pipe(
            Effect.andThen(deliver.await),
            Effect.as(heldGateway),
          ),
          write: (line) => {
            lines.push(line);
          },
        }).pipe(Effect.result, Effect.ensuring(queued.open), Effect.forkChild);
        yield* queued.await;
        const interrupt =
          reason === "interrupt"
            ? yield* Fiber.interrupt(session).pipe(Effect.forkChild)
            : undefined;
        yield* TestClock.adjust(interrupt ? "0 millis" : "1 millis");
        yield* cleaning.await;
        const closedBeforeDelivery = !open;
        yield* deliver.open;
        const outcome = yield* Fiber.join(cli);
        const stillJoining = session.pollUnsafe() === undefined;
        yield* resume.open;
        if (interrupt) yield* Fiber.join(interrupt);
        expect(wasOpen).toBe(true);
        expect(closedBeforeDelivery).toBe(true);
        expect(stillJoining).toBe(true);
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { phase: "conflict" },
        });
        expect(lines).toEqual([]);
        if (interrupt) return;
        const result = yield* Fiber.join(session);
        expect(result.calls).toHaveLength(3);
        if (stage === "writable") {
          expect(result.outcome._tag).toBe("Failure");
          expect(result.output).toHaveLength(1);
          return;
        }
        expect(result.output[1]).toMatchObject({
          id: get.id,
          error: { code: -32603 },
        });
        expect(result.output[2]).toMatchObject({
          id: 12,
          error: { code: -32003 },
        });
      }).pipe(Effect.provide(TestClock.layer()));
    }).pipe(Effect.runPromise),
);

test("operator CLI preserves session methods and refuses a stalled read", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(heldGateway.recordedAt);
    let open = true;
    const lines: string[] = [];
    const window = heldWindow(yield* Clock.Clock);
    const run = (read: Effect.Effect<unknown>) =>
      heldEnvironmentCommand(["environment", "get"], {
        [recoveryReader]: true,
        window,
        expected: heldGateway,
        read,
        current() {
          return this.expected === heldGateway && open;
        },
        refuse() {
          open = false;
        },
        write(line) {
          if (this.expected === heldGateway) lines.push(line);
        },
      });
    yield* run(Effect.succeed(heldGateway));
    expect(lines).toHaveLength(1);
    const pending = yield* run(Effect.never).pipe(
      Effect.flip,
      Effect.forkChild,
    );
    yield* TestClock.adjust("10 seconds");
    expect((yield* Fiber.join(pending)).phase).toBe("conflict");
    expect(open).toBe(false);
    expect(lines).toHaveLength(1);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("interrupting a held CLI read closes the window while cleanup waits", () =>
  Effect.gen(function* () {
    const started = yield* Latch.make();
    const cleaning = yield* Latch.make();
    const resume = yield* Latch.make();
    let open = true;
    const command = yield* heldEnvironmentCommand(["environment", "get"], {
      [recoveryReader]: true,
      window: heldWindow(yield* Clock.Clock),
      expected: heldGateway,
      current: () => open,
      refuse: () => {
        open = false;
      },
      read: started.open.pipe(
        Effect.andThen(Effect.never),
        Effect.ensuring(cleaning.open.pipe(Effect.andThen(resume.await))),
      ),
      write: () => {
        throw new Error("unexpected output");
      },
    }).pipe(Effect.forkChild);
    yield* started.await;
    const stopping = yield* Fiber.interrupt(command).pipe(Effect.forkChild);
    yield* cleaning.await;
    yield* Effect.yieldNow;
    const closedAtCleanup = !open;
    yield* resume.open;
    yield* Fiber.join(stopping);
    expect(closedAtCleanup).toBe(true);
  }).pipe(Effect.runPromise));

test.each(["read", "transport", "decode", "current", "write", "refuse"])(
  "held CLI redacts private diagnostics from %s failures",
  (failure) =>
    Effect.gen(function* () {
      const marker = "private-session-diagnostic";
      const defect = new Error(marker);
      let open = true;
      const lines: string[] = [];
      const result = yield* heldEnvironmentCommand(["environment", "get"], {
        [recoveryReader]: true,
        window: heldWindow(yield* Clock.Clock),
        expected: heldGateway,
        current() {
          if (failure === "current") throw defect;
          return open;
        },
        refuse() {
          open = false;
          if (failure === "refuse") throw defect;
        },
        read:
          failure === "transport"
            ? Effect.fail(
                Object.assign(PlanError.make({ phase: "grant" }), {
                  message: marker,
                }),
              )
            : Effect.sync(() => {
                if (failure === "read" || failure === "refuse") throw defect;
                if (failure === "decode")
                  return {
                    ...heldGateway,
                    get scope() {
                      throw defect;
                    },
                  };
                return heldGateway;
              }),
        write(line) {
          if (failure === "write") throw defect;
          lines.push(line);
        },
      }).pipe(Effect.exit);
      expect(open).toBe(false);
      expect(lines).toEqual([]);
      if (Exit.isSuccess(result))
        return yield* Effect.die("unexpected success");
      expect(Cause.pretty(result.cause)).not.toContain(marker);
      expect(Cause.hasDies(result.cause)).toBe(false);
      expect(Cause.hasFails(result.cause)).toBe(true);
    }).pipe(Effect.runPromise),
);

test.each(["post", "join", "writable", "cli"])(
  "recovery checks elapsed time at %s completion when the timer hasn't fired",
  (stage) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      for (const late of [false, true]) {
        let elapsed = 0n;
        const clock = {
          currentTimeMillisUnsafe: () => wall,
          monotonicTimeNanosUnsafe: () => elapsed,
        };
        const pause = Effect.sync(() => {
          elapsed = late ? 10_000_000_000n : 9_999_999_999n;
        });
        let closed = false;
        const refuse = () => {
          closed = true;
        };
        if (stage === "cli") {
          const lines: string[] = [];
          const result = yield* heldEnvironmentCommand(["environment", "get"], {
            [recoveryReader]: true,
            expected: heldGateway,
            window: heldWindow(clock),
            current: () => !closed,
            refuse,
            read: pause.pipe(Effect.as(heldGateway)),
            write(line) {
              lines.push(line);
            },
          }).pipe(Effect.result);
          expect(lines).toHaveLength(late ? 0 : 1);
          expect(result._tag).toBe(late ? "Failure" : "Success");
        } else {
          let first = true;
          const result = yield* client(
            () => {
              const id = first ? get.id : 12;
              first = false;
              return gatewayView(id, heldGateway);
            },
            false,
            undefined,
            get,
            "retry",
            {
              shareRefusal: refuse,
              operatorClock: clock,
              ...(stage === "post"
                ? { beforeReply: pause }
                : stage === "join"
                  ? { join: () => pause }
                  : { capacity: () => pause }),
            },
          );
          expect(
            encode(result.output).includes(heldGateway.incidentEvidence),
          ).toBe(!late);
        }
        expect(closed).toBe(late);
      }
    }).pipe(Effect.runPromise),
);

test.each(["private", "registered"])(
  "a failed output wait closes access before %s cleanup blocks",
  (mode) =>
    Effect.gen(function* () {
      const blocked = yield* Latch.make();
      const resume = yield* Latch.make();
      let open = true;
      const refuse = () => {
        open = false;
      };
      const cleanup = blocked.open.pipe(Effect.andThen(resume.await));
      const failed = Effect.fail(PlanError.make({ phase: "output" }));
      const window = heldWindow(yield* Clock.Clock);
      const reader = yield* client(
        () => gatewayView(get.id, heldGateway),
        false,
        undefined,
        get,
        "retry",
        {
          sharedWindow: window,
          shareRefusal: refuse,
          ...(mode === "private"
            ? { capacity: () => failed, capacityCleanup: cleanup }
            : {
                capacity: () =>
                  Effect.addFinalizer(() => cleanup).pipe(
                    Effect.andThen(failed),
                  ),
              }),
        },
      ).pipe(Effect.ensuring(blocked.open), Effect.forkChild);
      yield* blocked.await;
      const closed = !open;
      const lines: string[] = [];
      const attempt = yield* heldEnvironmentCommand(["environment", "get"], {
        [recoveryReader]: true,
        expected: heldGateway,
        window,
        current: () => open,
        refuse,
        read: Effect.succeed(heldGateway),
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result);
      const joining = reader.pollUnsafe() === undefined;
      yield* resume.open;
      const result = yield* Fiber.join(reader);
      expect(closed).toBe(true);
      expect(joining).toBe(true);
      expect(lines).toEqual([]);
      expect(attempt._tag).toBe("Failure");
      expect(result.outcome._tag).toBe("Failure");
    }).pipe(Effect.runPromise),
);

test.each([1, 2])(
  "a throwing host refusal fails stdio and retries the shared latch (%i throws)",
  (throws) =>
    Effect.gen(function* () {
      let attempts = 0;
      const result = yield* client(
        () =>
          Response.json({
            jsonrpc: "2.0",
            id: get.id,
            error: { code: -32009, message: "private" },
          }),
        false,
        undefined,
        get,
        "retry",
        {
          shareRefusal: () => {
            if (++attempts <= throws) throw new Error("private");
          },
        },
      );
      expect(result.outcome._tag).toBe("Failure");
      expect(attempts).toBeGreaterThan(1);
      expect(result.refused).toBe(true);
      expect(encode(result.output)).not.toContain("private");
      expect(result.output[1]).toMatchObject({
        error: {
          code: throws === 1 ? -32009 : -32603,
          message: "Stop and reconcile independently. Keep writes held.",
        },
      });
    }).pipe(Effect.runPromise),
);

test("a buffered cancellation preempts initialization and a fresh request ID", () =>
  Effect.gen(function* () {
    const result = yield* client(
      () => gatewayView(12, heldGateway),
      false,
      undefined,
      {
        jsonrpc: "2.0",
        method: "notifications/cancelled",
        params: { requestId: get.id },
      },
      "retry",
    );
    expect(result.calls).toHaveLength(0);
    expect(result.refused).toBe(true);
    expect(result.output[0]).toMatchObject({ id: 1, error: { code: -32003 } });
    expect(result.output[1]).toMatchObject({ id: 12, error: { code: -32600 } });
  }).pipe(Effect.runPromise));

test.each([
  ["last valid millisecond", 30_000, 30_001, true],
  ["expired confirmation", 30_001, 60_000, false],
  ["expired approval", 20_000, 20_000, false],
] as const)(
  "stdio checks the original operator window after current() returns (%s)",
  (_, delay, authorityMs, allowed) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      const result = yield* client(
        () => gatewayView(get.id, heldGateway),
        false,
        undefined,
        get,
        true,
        {
          operatorClock: {
            currentTimeMillisUnsafe: () => wall,
            monotonicTimeNanosUnsafe: () => 0n,
          },
          pauseAfterCurrent: {
            elapsed: BigInt(delay) * 1_000_000n,
            authorityMs,
          },
        },
      );
      expect(result.calls).toHaveLength(3);
      expect(encode(result.output[1])).toContain(
        allowed
          ? heldGateway.incidentEvidence
          : "Stop and reconcile independently.",
      );
      if (!allowed)
        expect(encode(result.output)).not.toContain(
          heldGateway.incidentEvidence,
        );
    }).pipe(Effect.runPromise),
);

test("a pin mismatch retries a throwing CLI refusal before a queued reply can escape", () =>
  Effect.gen(function* () {
    const queued = yield* Latch.make();
    const resume = yield* Latch.make();
    let attempts = 0;
    let open = true;
    const lines: string[] = [];
    const window = heldWindow(yield* Clock.Clock);
    const run = (read: Effect.Effect<unknown>) =>
      heldEnvironmentCommand(["environment", "get"], {
        [recoveryReader]: true,
        expected: heldGateway,
        window,
        current: () => open,
        refuse() {
          if (++attempts === 1) throw new Error("private");
          open = false;
        },
        read,
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result);
    const pending = yield* run(
      queued.open.pipe(Effect.andThen(resume.await), Effect.as(heldGateway)),
    ).pipe(Effect.forkChild);
    yield* queued.await;
    const first = yield* run(
      Effect.succeed({
        ...heldGateway,
        incidentEvidence: heldGateway.evidence,
      }),
    );
    const closed = !open;
    yield* resume.open;
    const other = yield* Fiber.join(pending);
    expect(first._tag).toBe("Failure");
    expect(closed).toBe(true);
    expect(other._tag).toBe("Failure");
    expect(lines).toEqual([]);
  }).pipe(Effect.runPromise));
