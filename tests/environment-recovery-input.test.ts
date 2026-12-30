import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Latch, Stream } from "effect";
import { TestClock } from "effect/testing";

import { Timestamp } from "../src/hosts/diagnostic-time.ts";
import {
  operatorCheckpoint,
  recoveryWindow,
  refuseOperator,
} from "../src/hosts/environment-clock.ts";
import {
  recoveryReader,
  recoveryRefusal,
} from "../src/hosts/environment-contract.ts";
import {
  EnvironmentStdio,
  serveEnvironmentStdio,
} from "../src/hosts/environment-stdio.ts";
import { heldEnvironmentCommand } from "../src/hosts/project-cli.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import {
  bytes,
  client,
  encode,
  gatewayView,
  get,
  initialize,
  jsonrpc,
  readerIdentity,
  start,
} from "./environment-stdio-client.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";

test.each([
  "oversized",
  "129th",
  "partial",
  "input",
  "current",
  "suspension",
  "writable",
  "write",
])("recovery refuses %s before the input finalizer can block", (failure) =>
  Effect.gen(function* () {
    const actor = yield* readerIdentity();
    const clock = yield* Clock.Clock;
    const checkpoint = operatorCheckpoint(clock);
    let suspension = 0n;
    const blocked = yield* Latch.make();
    const resume = yield* Latch.make();
    let closed = false;
    let posts = 0;
    const atLimit = yield* Latch.make();
    const marker = "private-input-diagnostic";
    const failed = Object.assign(PlanError.make({ phase: "evidence" }), {
      message: marker,
    });
    const frames =
      failure === "129th"
        ? bytes(
            ...start,
            ...Array.from({ length: 126 }, (_, i) => ({
              id: i + 2,
              jsonrpc,
              method: "ping",
            })),
          )
        : failure === "oversized"
          ? new Uint8Array(16385)
          : failure === "partial"
            ? Uint8Array.of(123)
            : bytes(initialize);
    const input = Stream.unwrap(
      Effect.gen(function* () {
        yield* Effect.addFinalizer(() =>
          blocked.open.pipe(Effect.andThen(resume.await)),
        );
        if (failure === "129th")
          return Stream.concat(
            Stream.make(frames),
            Stream.fromEffect(
              atLimit.await.pipe(
                Effect.as(bytes({ id: 128, jsonrpc, method: "ping" })),
              ),
            ),
          );
        return failure === "input" ? Stream.fail(failed) : Stream.make(frames);
      }),
    );
    const session = yield* serveEnvironmentStdio.pipe(
      Effect.provideService(EnvironmentStdio, {
        actor,
        input,
        recovery: {
          expected: heldGateway,
          window: recoveryWindow(
            {
              currentTimeMillisUnsafe: () => clock.currentTimeMillisUnsafe(),
              monotonicTimeNanosUnsafe: () =>
                clock.monotonicTimeNanosUnsafe() + suspension,
            },
            checkpoint,
            Timestamp.make(checkpoint.wall + 60_000),
            () => true,
          ),
          refuse() {
            closed = true;
          },
        },
        current() {
          if (failure === "current") throw failed;
          if (failure === "suspension") suspension = 3_601_000_000_000n;
          return !closed;
        },
        post: () =>
          Effect.sync(() => {
            const id = ++posts;
            if (id === 127) atLimit.openUnsafe();
            return Response.json({
              jsonrpc,
              id,
              result:
                id === 1
                  ? {
                      protocolVersion: initialize.params.protocolVersion,
                      capabilities: { tools: {} },
                      serverInfo: { name: "laranja", version: "0.1.0" },
                    }
                  : {},
            });
          }),
        writable: failure === "writable" ? Effect.fail(failed) : Effect.void,
        write() {
          if (failure === "write") throw failed;
        },
      }),
      Effect.result,
      Effect.forkChild,
    );
    yield* blocked.await;
    const closedAtBlock = closed;
    yield* resume.open;
    const result = yield* Fiber.join(session);
    expect(closedAtBlock).toBe(true);
    if (failure === "suspension") {
      expect(posts).toBe(0);
      expect(result._tag).toBe("Success");
      return;
    }
    expect(result._tag).toBe("Failure");
    if (result._tag === "Failure")
      expect(result.failure.message).not.toContain(marker);
    if (failure === "129th") expect(posts).toBe(127);
  }).pipe(Effect.runPromise),
);

const cancel = {
  jsonrpc,
  method: "notifications/cancelled",
  params: { requestId: get.id },
};
test.each([
  ["buffered cancellation", bytes(cancel), null],
  ["split cancellation", bytes(cancel), null],
  ["malformed JSON", Buffer.from("{\n"), -32700],
  ["invalid envelope", bytes({ ...get, id: null }), -32600],
  ["batch", bytes([get]), -32600],
  ["null params", bytes({ ...get, id: 11, params: null }), -32600],
  ["boolean params", bytes({ ...get, id: 11, params: false }), -32600],
  ["numeric params", bytes({ ...get, id: 11, params: 0 }), -32600],
  ["string params", bytes({ ...get, id: 11, params: "" }), -32600],
  [
    "escaped cancellation",
    Buffer.from(
      encode({
        ...cancel,
        params: { ...cancel.params, reason: "can’t" },
      }).replace("’", "\\u2019") + "\n",
    ),
    -32700,
  ],
] as const)(
  "recovery observes %s before releasing blocked stdio and CLI replies",
  (failure, frame, code) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(wall);
        const window = heldWindow(yield* Clock.Clock);
        const blocked = yield* Latch.make();
        const resume = yield* Latch.make();
        const queued = yield* Latch.make();
        const deliver = yield* Latch.make();
        const lines: string[] = [];
        const cli = yield* heldEnvironmentCommand(["environment", "get"], {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          current: () => true,
          refuse() {},
          read: queued.open.pipe(
            Effect.andThen(deliver.await),
            Effect.as(heldGateway),
          ),
          write(line) {
            lines.push(line);
          },
        }).pipe(Effect.result, Effect.forkChild);
        yield* queued.await;
        const input =
          failure === "buffered cancellation"
            ? Stream.make(Buffer.concat([bytes(...start, get), frame]))
            : Stream.concat(
                Stream.make(bytes(...start, get), frame.subarray(0, -1)),
                Stream.fromEffect(
                  blocked.await.pipe(
                    Effect.as(
                      Buffer.concat([
                        frame.subarray(-1),
                        bytes({ ...get, id: 12 }),
                      ]),
                    ),
                  ),
                ),
              );
        const reader = yield* client(
          () => gatewayView(get.id, heldGateway),
          false,
          undefined,
          get,
          "retry",
          {
            sharedWindow: window,
            input,
            capacity: () => blocked.open.pipe(Effect.andThen(resume.await)),
          },
        ).pipe(Effect.forkChild);
        yield* blocked.await;
        yield* TestClock.adjust("0 millis");
        const closed = !window.active();
        yield* deliver.open;
        const outcome = yield* Fiber.join(cli);
        yield* resume.open;
        const result = yield* Fiber.join(reader);
        expect(closed).toBe(true);
        expect(lines).toEqual([]);
        expect(outcome).toMatchObject({
          _tag: "Failure",
          failure: { guidance: recoveryRefusal },
        });
        expect(result.refused).toBe(true);
        expect(result.output[1]).toMatchObject({
          id: get.id,
          error: { message: recoveryRefusal },
        });
        expect(encode(result.output)).not.toContain(
          heldGateway.incidentEvidence,
        );
        if (code !== null)
          expect(result.output[2]).toMatchObject({
            id: null,
            error: { code, message: recoveryRefusal },
          });
        if (failure !== "buffered cancellation") {
          expect(result.calls).toHaveLength(3);
          expect(result.output.at(-1)).toMatchObject({
            id: 12,
            error: { code: -32003 },
          });
        }
      }).pipe(Effect.provide(TestClock.layer()));
    }).pipe(Effect.runPromise),
);

test.each(["producer", "input join"])(
  "a failed %s stop notification cannot become a clean EOF after successful retry",
  (when) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      let attempts = 0;
      const refuse = () => {
        if (++attempts === 1) throw new Error("private diagnostic");
      };
      const stop = Effect.sync(() => refuseOperator({ window, refuse }));
      const result = yield* client(
        () => gatewayView(get.id, heldGateway),
        false,
        undefined,
        get,
        true,
        {
          sharedWindow: window,
          shareRefusal: refuse,
          ...(when === "producer"
            ? {
                input: Stream.make(bytes(...start, get)),
                beforeReply: stop.pipe(Effect.asVoid),
              }
            : {
                input: Stream.unwrap(
                  Effect.addFinalizer(() => stop).pipe(Effect.as(Stream.empty)),
                ),
              }),
        },
      );
      expect(window.notificationFailed).toBe(true);
      expect(attempts).toBeGreaterThan(2);
      expect(result.outcome._tag).toBe("Failure");
      expect(encode(result.output)).not.toContain(heldGateway.incidentEvidence);
      expect(encode(result.output)).not.toContain("private diagnostic");
    }).pipe(Effect.runPromise),
);

test.each(["length", "iterator", "resize"])(
  "held stdio input cannot hide a trailing cancellation with a forged %s",
  (fault) =>
    Effect.gen(function* () {
      const accepted = bytes(...start, get);
      const frames = bytes(...start, get, {
        jsonrpc,
        method: "notifications/cancelled",
        params: { requestId: get.id },
      });
      let touched = false;
      const input = () => {
        if (fault === "resize") {
          const storage = new ArrayBuffer(frames.length, {
            maxByteLength: frames.length,
          });
          const chunk = new Uint8Array(storage);
          chunk.set(frames);
          Object.defineProperty(chunk, "length", {
            get() {
              touched = true;
              storage.resize(accepted.length);
              return accepted.length;
            },
          });
          return chunk;
        }
        Object.defineProperty(frames, Symbol.iterator, {
          value: () => accepted.values(),
        });
        if (fault === "length")
          Object.defineProperty(frames, "length", { value: accepted.length });
        return frames;
      };
      const result = yield* client(
        () => gatewayView(get.id, heldGateway),
        false,
        undefined,
        get,
        true,
        { input: Stream.make(input()) },
      );
      expect(touched).toBe(false);
      expect(result.refused).toBe(true);
      expect(result.calls).toHaveLength(0);
      expect(encode(result.output)).not.toContain(heldGateway.incidentEvidence);
    }).pipe(Effect.runPromise),
);

test.each(["resizable", "shared", "ordinary shared"])(
  "stdio rejects an otherwise valid frame on %s storage",
  (fault) =>
    Effect.gen(function* () {
      const frames = bytes(...start, get);
      const storage =
        fault === "resizable"
          ? new ArrayBuffer(frames.length, { maxByteLength: frames.length })
          : new SharedArrayBuffer(frames.length);
      const chunk = new Uint8Array(storage);
      chunk.set(frames);
      const result = yield* client(
        () => gatewayView(get.id, heldGateway),
        false,
        undefined,
        get,
        fault !== "ordinary shared",
        { input: Stream.make(chunk) },
      );
      expect(result.outcome._tag).toBe("Failure");
      expect(result.calls).toHaveLength(0);
      if (fault !== "ordinary shared") expect(result.refused).toBe(true);
    }).pipe(Effect.runPromise),
);
