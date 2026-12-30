import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Latch, type Scope, Stream } from "effect";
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
import { gatewayHandler } from "../src/hosts/gateway.ts";
import { heldEnvironmentCommand } from "../src/hosts/project-cli.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { environmentSite } from "./environment-client-fixture.ts";
import {
  client,
  encode,
  gatewayView,
  get,
} from "./environment-stdio-client.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";
import { owner, trackedAccess } from "./site-fixture.ts";

const args = ["environment", "get"];
const changed = { ...heldGateway, incidentEvidence: heldGateway.evidence };

test.each([
  ["last valid millisecond", 30_000, 30_001, true],
  ["expired confirmation", 30_001, 60_000, false],
  ["expired approval", 20_000, 20_000, false],
  ["sink lookup", 0, 60_000, false],
] as const)(
  "held CLI checks the original deadlines through final output (%s)",
  (stage, delay, authorityMs, allowed) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      let elapsed = 0n;
      const clock = {
        currentTimeMillisUnsafe: () => wall,
        monotonicTimeNanosUnsafe: () => elapsed,
      };
      const window = recoveryWindow(
        clock,
        operatorCheckpoint(clock),
        Timestamp.make(wall + authorityMs),
        () => true,
      );
      elapsed = 5_000_000_000n;
      let received = false;
      let open = true;
      const lines: string[] = [];
      const result = yield* heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        window,
        expected: heldGateway,
        read: Effect.sync(() => {
          received = true;
          return heldGateway;
        }),
        current() {
          const eligible = open;
          if (received && delay) elapsed = BigInt(delay) * 1_000_000n;
          return eligible;
        },
        refuse() {
          open = false;
        },
        get write() {
          if (stage === "sink lookup") open = false;
          return (line: string): undefined => {
            lines.push(line);
          };
        },
      }).pipe(Effect.result);
      expect(received).toBe(true);
      expect(lines).toHaveLength(allowed ? 1 : 0);
      expect(open).toBe(allowed);
      expect(result._tag).toBe(allowed ? "Success" : "Failure");
    }).pipe(Effect.runPromise),
);

test.each([
  "mismatched pin",
  "read failure",
  "malformed response",
  "defect",
  "private failure",
])("the held CLI refuses a %s before the producer join can block", (failure) =>
  Effect.gen(function* () {
    const clock = yield* Clock.Clock;
    const window = heldWindow(clock);
    const blocked = yield* Latch.make();
    const resume = yield* Latch.make();
    const lines: string[] = [];
    let open = true;
    const host = {
      window,
      refuse() {
        open = false;
      },
    };
    const run = (read: Effect.Effect<unknown, PlanError, Scope.Scope>) =>
      heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        ...host,
        expected: heldGateway,
        current: () => true,
        read,
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result);
    const producer = Effect.gen(function* () {
      const cleanup = blocked.open.pipe(Effect.andThen(resume.await));
      if (failure === "private failure")
        return yield* Effect.fail(PlanError.make({ phase: "grant" })).pipe(
          Effect.onError(() => Effect.sync(() => refuseOperator(host))),
          Effect.ensuring(cleanup),
        );
      yield* Effect.addFinalizer(() => cleanup);
      if (failure === "read failure")
        return yield* PlanError.make({ phase: "grant" });
      if (failure === "defect") return yield* Effect.die("private");
      return failure === "mismatched pin" ? changed : {};
    });
    const first = yield* run(producer).pipe(
      Effect.ensuring(blocked.open),
      Effect.forkChild,
    );
    yield* blocked.await;
    const stopped = !open;
    const stillJoining = first.pollUnsafe() === undefined;
    const sibling = yield* run(Effect.succeed(heldGateway));
    yield* resume.open;
    const outcome = yield* Fiber.join(first);
    expect(stillJoining).toBe(true);
    expect(stopped).toBe(true);
    expect(sibling._tag).toBe("Failure");
    expect(outcome._tag).toBe("Failure");
    expect(lines).toEqual([]);
  }).pipe(Effect.runPromise),
);

test.each([
  ["cli", "cli"],
  ["cli", "stdio"],
  ["stdio", "cli"],
  ["stdio", "stdio"],
] as const)(
  "a %s refusal survives a broken host callback and withholds queued %s output",
  (first, queued) =>
    Effect.gen(function* () {
      const clock = yield* Clock.Clock;
      const window = heldWindow(clock);
      const waiting = yield* Latch.make();
      const resume = yield* Latch.make();
      const pause = waiting.open.pipe(Effect.andThen(resume.await));
      const lines: string[] = [];
      let attempts = 0;
      let admittedDuringNotification = false;
      const refuse = () => {
        admittedDuringNotification ||= window.active();
        attempts++;
        throw new Error("private");
      };
      const cli = (hold: boolean) =>
        heldEnvironmentCommand(args, {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          current: () => true,
          refuse,
          read: hold
            ? pause.pipe(Effect.as(heldGateway))
            : Effect.succeed(changed),
          write(line) {
            lines.push(line);
          },
        }).pipe(
          Effect.result,
          Effect.map(() => lines),
        );
      const stdio = (hold: boolean) =>
        client(
          () => gatewayView(get.id, hold ? heldGateway : changed),
          false,
          undefined,
          get,
          "retry",
          {
            sharedWindow: window,
            shareRefusal: refuse,
            ...(hold ? { capacity: () => pause } : {}),
          },
        ).pipe(Effect.map(({ output }) => output));
      const run = { cli, stdio };
      const pending = yield* run[queued](true).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      const stillWaiting = pending.pollUnsafe() === undefined;
      const initial = yield* run[first](false);
      const refused = attempts;
      yield* resume.open;
      const replies = yield* Fiber.join(pending);
      expect(stillWaiting).toBe(true);
      expect(refused).toBeGreaterThanOrEqual(2);
      expect(admittedDuringNotification).toBe(false);
      expect(window.active()).toBe(false);
      expect(encode(initial)).not.toContain("private");
      expect(encode(replies)).not.toContain(heldGateway.incidentEvidence);
      expect(encode(replies)).not.toContain("private");
    }).pipe(Effect.runPromise),
);

test.each([
  ["cli", "before"],
  ["stdio", "before"],
  ["capacity", "before"],
  ["cli", "during"],
  ["stdio", "during"],
  ["capacity", "during"],
] as const)(
  "a %s deadline %s a stalled join blocks siblings even with the timer pending",
  (stage, when) =>
    Effect.gen(function* () {
      const wall = yield* Clock.currentTimeMillis;
      yield* Effect.gen(function* () {
        yield* TestClock.setTime(wall);
        let tick = 0n;
        const window = heldWindow({
          currentTimeMillisUnsafe: () => wall,
          monotonicTimeNanosUnsafe: () => tick,
        });
        const started = yield* Latch.make();
        const reply = yield* Latch.make();
        const joining = yield* Latch.make();
        const release = yield* Latch.make();
        const queued = yield* Latch.make();
        const deliver = yield* Latch.make();
        const pause = started.open.pipe(Effect.andThen(reply.await));
        const cleanup = joining.open.pipe(Effect.andThen(release.await));
        const scoped = Effect.addFinalizer(() => cleanup).pipe(
          Effect.andThen(pause),
        );
        const lines: string[] = [];
        let notified = false;
        const refuse = () => {
          notified = true;
        };
        const cli = (wait: Effect.Effect<void, never, Scope.Scope>) =>
          heldEnvironmentCommand(args, {
            [recoveryReader]: true,
            window,
            expected: heldGateway,
            current: () => true,
            refuse,
            read: wait.pipe(Effect.as(heldGateway)),
            write(line) {
              lines.push(line);
            },
          }).pipe(Effect.result, Effect.asVoid);
        const run =
          stage === "cli"
            ? cli(scoped)
            : client(
                () => gatewayView(get.id, heldGateway),
                false,
                undefined,
                get,
                "retry",
                {
                  sharedWindow: window,
                  shareRefusal: refuse,
                  ...(stage === "capacity"
                    ? { capacity: () => scoped }
                    : { beforeReply: pause, join: () => cleanup }),
                },
              ).pipe(
                Effect.tap(({ output }) =>
                  Effect.sync(() => {
                    expect(encode(output)).not.toContain(
                      heldGateway.incidentEvidence,
                    );
                  }),
                ),
                Effect.asVoid,
              );
        const primary = yield* run.pipe(
          Effect.ensuring(started.open),
          Effect.forkChild,
        );
        yield* started.await;
        // The queued reply is one millisecond younger, still inside its own deadline.
        tick = 1_000_000n;
        const sibling = yield* cli(
          queued.open.pipe(Effect.andThen(deliver.await)),
        ).pipe(Effect.ensuring(queued.open), Effect.forkChild);
        yield* queued.await;
        tick = when === "before" ? 10_000_000_000n : 9_999_999_999n;
        yield* reply.open;
        yield* joining.await;
        const signalled = notified;
        tick = 10_000_000_000n;
        yield* deliver.open;
        yield* Fiber.join(sibling);
        const closed = !window.active();
        const blocked = primary.pollUnsafe() === undefined;
        yield* release.open;
        yield* Fiber.join(primary);
        expect(blocked).toBe(true);
        expect(lines).toEqual([]);
        expect(closed).toBe(true);
        expect(signalled).toBe(when === "before");
        expect(yield* Clock.currentTimeMillis).toBe(wall);
      }).pipe(Effect.provide(TestClock.layer()));
    }).pipe(Effect.runPromise),
);

test("completed joins release their deadlines without renewing the confirmation", () =>
  Effect.gen(function* () {
    const wall = yield* Clock.currentTimeMillis;
    let tick = 0n;
    const window = heldWindow({
      currentTimeMillisUnsafe: () => wall,
      monotonicTimeNanosUnsafe: () => tick,
    });
    let count = 0;
    const read = heldEnvironmentCommand(args, {
      [recoveryReader]: true,
      window,
      expected: heldGateway,
      current: () => true,
      refuse: window.close,
      read: Effect.succeed(heldGateway),
      write() {
        count++;
      },
    });
    yield* read;
    tick = 10_000_000_000n;
    yield* read;
    tick = 30_000_000_001n;
    expect((yield* Effect.flip(read)).phase).toBe("conflict");
    expect(count).toBe(2);
  }).pipe(Effect.runPromise));

test.each([0, 1, 2])(
  "held CLI gives independent recovery guidance when notification throws %i times",
  (throws) =>
    Effect.gen(function* () {
      let attempts = 0;
      const window = heldWindow(yield* Clock.Clock);
      const error = yield* heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        window,
        expected: heldGateway,
        current: () => true,
        refuse() {
          if (++attempts <= throws) throw new Error("private diagnostic");
        },
        read: Effect.succeed(changed),
        write() {
          throw new Error("unexpected output");
        },
      }).pipe(Effect.flip);
      expect(error.message).toBe(recoveryRefusal);
      expect(error).toMatchObject({
        _tag: "HeldReadError",
        phase: "conflict",
        notificationFailed: throws > 0,
        guidance: recoveryRefusal,
      });
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each([
  ["cli", "tick", 5000],
  ["cli", "tick", 20000],
  ["cli", "wall", 20000],
  ["stdio", "tick", 5000],
  ["capacity", "tick", 20000],
] as const)(
  "%s rejects a %s rewind across the producer join with authority lasting %i ms",
  (stage, kind, expiry) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let millis = 0;
      const clock = {
        currentTimeMillisUnsafe: () => now + (kind === "wall" ? millis : 0),
        monotonicTimeNanosUnsafe: () =>
          kind === "tick" ? BigInt(millis) * 1_000_000n : 0n,
      };
      const window = recoveryWindow(
        clock,
        operatorCheckpoint(clock),
        Timestamp.make(now + expiry),
        () => true,
      );
      const advance = Effect.sync(() => {
        millis = 9000;
      });
      const rewind = Effect.sync(() => {
        millis = 1000;
      });
      const scoped = Effect.addFinalizer(() => rewind).pipe(
        Effect.andThen(advance),
      );
      if (stage === "cli") {
        const lines: string[] = [];
        const result = yield* heldEnvironmentCommand(args, {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          current: () => true,
          refuse() {},
          read: scoped.pipe(Effect.as(heldGateway)),
          write(line) {
            lines.push(line);
          },
        }).pipe(Effect.result);
        expect(lines).toEqual([]);
        expect(result._tag).toBe("Failure");
      } else {
        const result = yield* client(
          () => gatewayView(get.id, heldGateway),
          false,
          undefined,
          get,
          "retry",
          {
            sharedWindow: window,
            ...(stage === "capacity"
              ? { capacity: () => scoped }
              : { beforeReply: advance, join: () => rewind }),
          },
        );
        expect(encode(result.output)).not.toContain(
          heldGateway.incidentEvidence,
        );
      }
      expect(millis).toBe(1000);
      millis = 9500;
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each([
  ["cli", true],
  ["post", true],
  ["writable", true],
  ["input", true],
  ["cli", false],
  ["input", false],
] as const)(
  "%s cleanup closes the window before a stalled join only on failure (failure %s)",
  (stage, fails) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const queued = yield* Latch.make();
      const deliver = yield* Latch.make();
      const joining = yield* Latch.make();
      const finish = yield* Latch.make();
      let notified = false;
      const refuse = () => {
        notified = true;
      };
      const joins = Effect.gen(function* () {
        // Finalizers run in reverse registration order.
        yield* Effect.addFinalizer(() =>
          joining.open.pipe(Effect.andThen(finish.await)),
        );
        yield* Effect.addFinalizer(() => {
          if (!fails) return Effect.void;
          if (stage === "input") throw new Error("private input diagnostic");
          return Effect.die("private diagnostic");
        });
      });
      const lines: string[] = [];
      const cli = (before: Effect.Effect<void, never, Scope.Scope>) =>
        heldEnvironmentCommand(args, {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          read: before.pipe(Effect.as(heldGateway)),
          current: () => true,
          refuse,
          write: (line) => {
            lines.push(line);
          },
        }).pipe(Effect.result);
      const sibling = yield* cli(
        queued.open.pipe(Effect.andThen(deliver.await)),
      ).pipe(Effect.ensuring(queued.open), Effect.forkChild);
      yield* queued.await;
      const sources = {
        post: { beforeReply: joins },
        writable: { capacity: () => joins },
        input: { input: Stream.unwrap(joins.pipe(Effect.as(Stream.empty))) },
      };
      const main =
        stage === "cli"
          ? cli(joins).pipe(Effect.asVoid)
          : client(
              () => gatewayView(get.id, heldGateway),
              false,
              undefined,
              get,
              "retry",
              {
                sharedWindow: window,
                shareRefusal: refuse,
                ...sources[stage],
              },
            ).pipe(Effect.asVoid);
      const producer = yield* main.pipe(
        Effect.ensuring(joining.open),
        Effect.forkChild,
      );
      yield* joining.await;
      const observed = notified;
      const active = window.active();
      yield* deliver.open;
      const reply = yield* Fiber.join(sibling);
      const waiting = producer.pollUnsafe() === undefined;
      const count = lines.length;
      yield* finish.open;
      yield* Fiber.join(producer);
      expect(waiting).toBe(true);
      expect(observed).toBe(fails);
      expect(active).toBe(!fails);
      expect(reply._tag).toBe(fails ? "Failure" : "Success");
      expect(count).toBe(fails ? 0 : 1);
      expect(window.active()).toBe(!fails);
    }).pipe(Effect.runPromise),
);

test.each(["cli", "stdio"])(
  "a shared refusal between admission and %s dispatch prevents producer invocation",
  (kind) =>
    Effect.gen(function* () {
      const actual = heldWindow(yield* Clock.Clock);
      const window = {
        ...actual,
        timeout:
          (refuse: () => void) =>
          <A, E, R>(work: Effect.Effect<A, E, R>) =>
            actual.timeout(refuse)(
              Effect.suspend(() => {
                actual.close();
                return work;
              }),
            ),
      };
      if (kind === "cli") {
        let reads = 0;
        const result = yield* heldEnvironmentCommand(args, {
          [recoveryReader]: true,
          window,
          expected: heldGateway,
          read: Effect.sync(() => {
            reads++;
            return heldGateway;
          }),
          current: () => true,
          refuse: actual.close,
          write: () => undefined,
        }).pipe(Effect.result);
        expect(result._tag).toBe("Failure");
        expect(reads).toBe(0);
      } else {
        const { calls } = yield* client(
          () => gatewayView(get.id, heldGateway),
          false,
          undefined,
          get,
          "retry",
          { sharedWindow: window },
        );
        expect(calls).toHaveLength(0);
      }
    }).pipe(Effect.runPromise),
);

test.each([
  "partial",
  "overflow",
  "detached namespace",
  "detached project",
  "detached mcp",
  "detached stdio",
  "short namespace",
  "short project",
  "short mcp",
  "short stdio",
  "resizable namespace",
  "shared mcp",
  "growable project",
  "shared stdio",
])(
  "a refusal closes a queued CLI before stalled body cancellation (%s)",
  (fault) =>
    Effect.gen(function* () {
      const { bindings, call } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      const waiting = yield* Latch.make();
      const release = yield* Latch.make();
      const lines: string[] = [];
      const queued = yield* heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        window,
        current: () => true,
        expected: heldGateway,
        refuse: window.close,
        read: waiting.open.pipe(
          Effect.andThen(release.await),
          Effect.as(heldGateway),
        ),
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result, Effect.forkChild);
      yield* waiting.await;
      const cancelling = Promise.withResolvers<void>();
      const finish = Promise.withResolvers<void>();
      Object.assign(bindings, { [recoveryReader]: window });
      const chunk = (() => {
        if (fault.startsWith("short"))
          return new TextEncoder().encode(encode(heldGateway) + "!");
        if (fault.startsWith("resizable"))
          return new Uint8Array(new ArrayBuffer(16, { maxByteLength: 64 }));
        if (fault.startsWith("shared"))
          return new Uint8Array(new SharedArrayBuffer(16));
        if (fault.startsWith("growable")) {
          // The ES2023 test types only declare the one-argument constructor.
          const storage: unknown = Reflect.construct(SharedArrayBuffer, [
            16,
            { maxByteLength: 64 },
          ]);
          if (!(storage instanceof SharedArrayBuffer))
            throw new Error("Missing shared buffer");
          expect(Reflect.get(storage, "growable")).toBe(true);
          return new Uint8Array(storage);
        }
        return new Uint8Array(16385);
      })();
      if (fault.startsWith("short")) {
        const length = chunk.length - 1;
        Object.defineProperties(chunk, {
          length: { value: length },
          byteLength: { value: length },
        });
      }
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            controller.enqueue(chunk);
            if (fault.startsWith("detached"))
              structuredClone(chunk.buffer, { transfer: [chunk.buffer] });
          },
          pull(controller) {
            controller.close();
          },
          cancel() {
            cancelling.resolve();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const reply = () =>
        new Response(body, {
          status: fault === "partial" ? 206 : 200,
          headers: {
            "Content-Type": "application/json",
            "Cache-Control": "no-store",
          },
        });
      bindings.ENVIRONMENTS = {
        getByName: () => ({ fetch: () => Promise.resolve(reply()) }),
      };
      const read = Effect.gen(function* () {
        if (fault.endsWith("stdio")) {
          const result = yield* client(reply, false, undefined, get, "retry", {
            sharedWindow: window,
          });
          expect(result.refused).toBe(true);
          expect(encode(result.output)).not.toContain(
            heldGateway.incidentEvidence,
          );
          return;
        }
        if (fault.endsWith("project") || fault.endsWith("mcp")) {
          const input = new Request(
            "https://example.org/p/" +
              (fault.endsWith("project") ? "project" : "mcp"),
            {
              method: "POST",
              headers: {
                "Content-Type": "application/json",
                "Content-Length": "1024",
                "X-Laranja-Command": "1",
                "Cf-Access-Jwt-Assertion": owner,
              },
            },
          );
          Object.defineProperty(input, "body", { value: body });
          const response = yield* gatewayHandler(trackedAccess)(
            input,
            bindings,
          );
          expect(response.status).toBe(400);
          expect(response.body).toBeNull();
          return;
        }
        const response = yield* Effect.promise(() => call("/p/environment"));
        expect(response.status).toBe(503);
      });
      const request = yield* read.pipe(
        Effect.ensuring(Effect.sync(() => cancelling.resolve())),
        Effect.forkChild,
      );
      yield* Effect.promise(() => cancelling.promise);
      const blocked = request.pollUnsafe() === undefined;
      const closed = !window.active();
      yield* release.open;
      const result = yield* Fiber.join(queued);
      finish.resolve();
      yield* Fiber.join(request);
      expect(blocked).toBe(true);
      expect(closed).toBe(true);
      expect(result._tag).toBe("Failure");
      expect(lines).toEqual([]);
    }).pipe(Effect.runPromise),
);

test.each([
  "route",
  "binding",
  "access",
  "tool",
  "protocol",
  "dashboard",
  "project",
  "mcp",
])(
  "the gateway withholds a queued CLI after %s refusal or withdrawal",
  (fault) =>
    Effect.gen(function* () {
      const { bindings, call } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      const waiting = yield* Latch.make();
      const release = yield* Latch.make();
      const lines: string[] = [];
      const queued = yield* heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        window,
        current: () => true,
        expected: heldGateway,
        refuse: window.close,
        read: waiting.open.pipe(
          Effect.andThen(release.await),
          Effect.as(heldGateway),
        ),
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result, Effect.forkChild);
      yield* waiting.await;
      Object.assign(bindings, { [recoveryReader]: window });
      if (fault === "binding")
        Object.assign(bindings, { ENVIRONMENT_EPOCH: "writer" });
      let forwarded = 0;
      bindings.ENVIRONMENTS = {
        getByName: () => ({
          fetch: () => {
            forwarded++;
            window.close();
            return Promise.resolve(
              Response.json(heldGateway, {
                headers: { "Cache-Control": "no-store" },
              }),
            );
          },
        }),
      };
      const path = fault === "route" ? "/p/identity" : "/p/environment";
      const command = { name: "get_environment", arguments: {} };
      const rpc = (name: string) => ({
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: {} },
      });
      const response = yield* Effect.promise(() => {
        switch (fault) {
          case "access":
            return call(path, undefined, "invalid");
          case "tool":
            return call("/p/mcp", rpc("list_previews"));
          case "protocol":
            return call("/p/mcp", {});
          case "mcp":
            return call("/p/mcp", rpc(command.name));
          case "project":
            return call("/p/project", command);
          case "dashboard":
          case "binding":
          case "route":
            return call(path);
        }
      });
      const closed = !window.active();
      yield* release.open;
      const result = yield* Fiber.join(queued);
      expect(forwarded).toBe(
        ["dashboard", "mcp", "project"].includes(fault) ? 1 : 0,
      );
      expect(yield* Effect.promise(() => response.text())).not.toContain(
        heldGateway.incidentEvidence,
      );
      expect(closed).toBe(true);
      expect(result._tag).toBe("Failure");
      expect(lines).toEqual([]);
    }).pipe(Effect.runPromise),
);

test.each(["disturbed", "locked"])(
  "the recovery namespace refuses a %s body before consuming the held record",
  (state) =>
    Effect.gen(function* () {
      const { bindings, call } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("\uFEFF"));
          controller.enqueue(new TextEncoder().encode(encode(heldGateway)));
          controller.close();
        },
      });
      const reply = new Response(body, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
      const reader = body.getReader();
      if (state === "disturbed") {
        yield* Effect.promise(() => reader.read());
        reader.releaseLock();
      }
      expect(reply.bodyUsed).toBe(state === "disturbed");
      expect(body.locked).toBe(state === "locked");
      Object.assign(bindings, { [recoveryReader]: window });
      bindings.ENVIRONMENTS = {
        getByName: () => ({ fetch: () => Promise.resolve(reply) }),
      };
      const refused = yield* Effect.promise(() => call("/p/environment"));
      if (state === "locked") reader.releaseLock();
      expect(refused.status).toBe(503);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each(["cli", "input"])(
  "%s samples expiry between registered joins before a later join rewinds the wall clock",
  (stage) =>
    Effect.gen(function* () {
      const now = yield* Clock.currentTimeMillis;
      let wall = now;
      const clock = {
        currentTimeMillisUnsafe: () => wall,
        monotonicTimeNanosUnsafe: () => 0n,
      };
      const window = recoveryWindow(
        clock,
        operatorCheckpoint(clock),
        Timestamp.make(now + 5000),
        () => true,
      );
      let refused = false;
      const refuse = () => {
        refused = true;
      };
      const joined: number[] = [];
      const joins = Effect.gen(function* () {
        for (const delay of [1000, 5000])
          yield* Effect.addFinalizer(() =>
            Effect.sync(() => {
              joined.push(delay);
              wall = now + delay;
            }),
          );
      });
      const lines: string[] = [];
      if (stage === "input")
        yield* client(
          () => gatewayView(get.id, heldGateway),
          false,
          undefined,
          get,
          "retry",
          {
            sharedWindow: window,
            shareRefusal: refuse,
            input: Stream.unwrap(joins.pipe(Effect.as(Stream.empty))),
          },
        );
      const command = yield* heldEnvironmentCommand(args, {
        [recoveryReader]: true,
        window,
        expected: heldGateway,
        current: () => true,
        refuse,
        read: (stage === "cli" ? joins : Effect.void).pipe(
          Effect.as(heldGateway),
        ),
        write(line) {
          lines.push(line);
        },
      }).pipe(Effect.result);
      expect(joined).toEqual([5000, 1000]);
      expect(lines).toEqual([]);
      expect(command._tag).toBe("Failure");
      expect(refused).toBe(true);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);
