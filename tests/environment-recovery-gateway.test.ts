import { expect, test } from "bun:test";
import { getEventListeners } from "node:events";

import { Cause, Clock, Effect, Fiber, Latch, Stream } from "effect";
import { customFetch } from "jose";

import { verifier } from "../src/hosts/access.ts";
import { recoveryReader } from "../src/hosts/environment-contract.ts";
import {
  EnvironmentStdio,
  serveEnvironmentStdio,
} from "../src/hosts/environment-stdio.ts";
import { copyChunk, pipelineMarker } from "../src/hosts/gateway-input.ts";
import { gatewayHandler } from "../src/hosts/gateway.ts";
import { environmentSite } from "./environment-client-fixture.ts";
import {
  bytes,
  client,
  encode,
  gatewayView,
  decode,
  get,
  initialize,
  list,
  readerIdentity,
  start,
} from "./environment-stdio-client.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";
import { owner, signingKeys, trackedAccess } from "./site-fixture.ts";

const request = (body: string) =>
  new Request("https://example.org/p/mcp", {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Cf-Access-Jwt-Assertion": owner,
    },
    body,
  });
const handle = gatewayHandler(trackedAccess);
const negotiate = (shared: boolean, explicit: boolean) =>
  Effect.gen(function* () {
    const { bindings } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    const key = shared ? recoveryReader : Symbol("operator recovery");
    Object.assign(bindings, { [key]: window });
    let reads = 0;
    bindings.ENVIRONMENTS = {
      getByName: () => ({
        async fetch(input: Request) {
          expect(new URL(input.url).pathname).toBe("/_environment");
          expect(input.headers.get("Cf-Access-Jwt-Assertion")).toBe(owner);
          reads++;
          return Response.json(heldGateway, {
            headers: { "Cache-Control": "no-store" },
          });
        },
      }),
    };
    const requests: string[] = [];
    const replies: unknown[] = [];
    const result = yield* serveEnvironmentStdio.pipe(
      Effect.provideService(EnvironmentStdio, {
        actor: yield* readerIdentity(),
        input: Stream.make(
          bytes(
            ...start,
            ...(explicit ? [list, get] : [get, { ...get, id: -1 }]),
          ),
        ),
        recovery: {
          window,
          expected: heldGateway,
          refuse() {
            window.close();
          },
        },
        current: window.active,
        post(body) {
          requests.push(body);
          return handle(request(body), bindings);
        },
        writable: Effect.void,
        write(frame) {
          replies.push(decode(new TextDecoder().decode(frame)));
        },
      }),
      Effect.exit,
    );
    expect(requests[0]).not.toContain(initialize.params.clientInfo.name);
    if (!shared) {
      expect(reads).toBe(0);
      expect(requests).toHaveLength(2);
      expect(decode(requests[1] ?? "")).toMatchObject({ method: "tools/list" });
      expect(window.active()).toBe(false);
      expect(encode(replies)).not.toContain(heldGateway.incidentEvidence);
      return;
    }
    expect(requests).toHaveLength(explicit ? 3 : 4);
    expect(replies[0]).toMatchObject({
      id: 1,
      result: { protocolVersion: initialize.params.protocolVersion },
    });
    expect(replies).toHaveLength(3);
    expect(decode(requests[1] ?? "")).toMatchObject({ method: "tools/list" });
    if (explicit)
      expect(replies[1]).toMatchObject({
        id: 2,
        result: { tools: [{ name: "get_environment" }] },
      });
    expect(replies[explicit ? 2 : 1]).toMatchObject({
      id: 3,
      result: { structuredContent: heldGateway },
    });
    if (!explicit) {
      expect(decode(requests[1] ?? "")).toMatchObject({ id: -1 });
      expect(decode(requests[3] ?? "")).not.toMatchObject({ id: -1 });
      expect(replies[2]).toMatchObject({
        id: -1,
        result: { structuredContent: heldGateway },
      });
    }
    expect(reads).toBe(explicit ? 1 : 2);
    expect(window.active()).toBe(true);
    expect(result._tag).toBe("Success");
  });

test.each([
  [true, true],
  [true, false],
  [false, true],
  [false, false],
] as const)(
  "held stdio verifies the recovery catalogue before its first read (shared symbol %s, explicit discovery %s)",
  (shared, explicit) =>
    negotiate(shared, explicit).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  '{"jsonrpc":"2.0","method":"notifications/cancelled","method":"notifications/initialized"}',
  '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":null,"params":{}}',
  '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"act_environment","name":"get_environment","arguments":{}}}',
])("ambiguous recovery input closes the shared window (%#)", (body) =>
  Effect.gen(function* () {
    const { bindings } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    const reply = yield* handle(request(body), bindings);
    expect(window.active()).toBe(false);
    expect(yield* Effect.promise(() => reply.json())).toMatchObject({
      error: { code: -32700 },
    });
  }).pipe(Effect.runPromise),
);

test.each([
  '{"name":"act_environment","name":"get_environment","arguments":{}}',
  '\uFEFF{"name":"get_environment","arguments":{}}',
])("held CLI rejects ambiguous input before forwarding (%#)", (body) =>
  Effect.gen(function* () {
    const { bindings, inputs } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    const input = new Request("https://example.org/p/project", {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Content-Length": String(Buffer.byteLength(body)),
        "X-Laranja-Command": "1",
        "Cf-Access-Jwt-Assertion": owner,
      },
      body,
    });
    const reply = yield* handle(input, bindings);
    expect(window.active()).toBe(false);
    expect(reply.status).toBe(400);
    expect(inputs).toEqual([]);
  }).pipe(Effect.runPromise),
);

test.each(["locked", "disturbed"])(
  "held stdio rejects a %s gateway response before delivery",
  (state) =>
    Effect.gen(function* () {
      const payload = yield* Effect.promise(() =>
        gatewayView(3, heldGateway).text(),
      );
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode("\uFEFF"));
          controller.enqueue(new TextEncoder().encode(payload));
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
      const window = heldWindow(yield* Clock.Clock);
      const session = yield* client(() => reply, false, undefined, get, true, {
        sharedWindow: window,
        input: Stream.make(bytes(...start, get)),
      });
      if (state === "locked") reader.releaseLock();
      if (state === "disturbed") {
        const remaining = body.getReader();
        const suffix = yield* Effect.promise(() => remaining.read());
        remaining.releaseLock();
        expect(suffix.done).toBe(false);
        expect(new TextDecoder().decode(suffix.value)).toBe(payload);
      }
      expect(encode(session.output)).not.toContain(
        heldGateway.incidentEvidence,
      );
      expect(session.calls).toHaveLength(3);
      expect(session.refused).toBe(true);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each(["namespace", "stdio", "metadata"])(
  "held reads refuse invalid %s before delivery",
  (mode) =>
    Effect.gen(function* () {
      const window = heldWindow(yield* Clock.Clock);
      const { bindings } = environmentSite();
      Object.assign(bindings, { [recoveryReader]: window });
      const text =
        mode === "namespace"
          ? encode(heldGateway)
          : yield* Effect.promise(() => gatewayView(3, heldGateway).text());
      const reply = new Response(null, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
      Object.defineProperty(reply, "body", {
        value: new ReadableStream<Uint16Array>({
          start(controller) {
            controller.enqueue(
              Uint16Array.from(new TextEncoder().encode(text)),
            );
            controller.close();
          },
        }),
      });
      let reads = 0;
      bindings.ENVIRONMENTS = {
        getByName: () => ({
          fetch() {
            reads++;
            return Promise.resolve(reply);
          },
        }),
      };
      if (mode === "stdio") {
        const result = yield* client(() => reply, false, undefined, get, true, {
          sharedWindow: window,
          input: Stream.make(bytes(...start, get)),
        });
        expect(encode(result.output)).not.toContain(
          heldGateway.incidentEvidence,
        );
      } else {
        const body = encode(
          mode === "metadata"
            ? { ...get, params: { ...get.params, _meta: {} } }
            : get,
        );
        const response = yield* handle(request(body), bindings);
        expect(reads).toBe(mode === "metadata" ? 0 : 1);
        expect(yield* Effect.promise(() => response.text())).not.toContain(
          heldGateway.incidentEvidence,
        );
      }
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test.each([
  ["mcp", "disturbed"],
  ["project", "disturbed"],
  ["mcp", "locked"],
  ["project", "locked"],
] as const)(
  "held %s refuses a %s request before parsing a valid suffix",
  (path, fault) =>
    Effect.gen(function* () {
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const suffix = new TextEncoder().encode(
        encode(path === "mcp" ? get : get.params),
      );
      const input = new Request("https://example.org/p/" + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(suffix.length),
          "X-Laranja-Command": "1",
          "Cf-Access-Jwt-Assertion": owner,
        },
        body: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new TextEncoder().encode("\uFEFF"));
            controller.enqueue(suffix);
            controller.close();
          },
        }),
      });
      const reader = input.body?.getReader();
      if (!reader) return yield* Effect.die("Missing request body");
      if (fault === "disturbed") {
        yield* Effect.promise(() => reader.read());
        reader.releaseLock();
      }
      expect(input.bodyUsed).toBe(fault === "disturbed");
      const reply = yield* handle(input, bindings);
      expect(input.body?.locked).toBe(fault === "locked");
      if (fault === "locked") reader.releaseLock();
      expect(reply.status).toBe(400);
      expect(inputs).toEqual([]);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise),
);

test("aborting the HTTP request immediately cancels the namespace read before headers", () => {
  // HTTP owns this signal independently of the handler fiber.
  const source = new AbortController();
  return Effect.gen(function* () {
    const { bindings } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    const waiting = yield* Latch.make();
    const release = Promise.withResolvers<Response>();
    let aborted = false;
    bindings.ENVIRONMENTS = {
      getByName: () => ({
        fetch(input) {
          input.signal.addEventListener(
            "abort",
            () => {
              aborted = true;
            },
            { once: true },
          );
          waiting.openUnsafe();
          return release.promise;
        },
      }),
    };
    const incoming = new Request(request(encode(get)), {
      signal: source.signal,
    });
    const pending = yield* handle(incoming, bindings).pipe(
      Effect.ensuring(waiting.open),
      Effect.forkChild,
    );
    yield* waiting.await;
    source.abort();
    const signalled = aborted;
    const closed = !window.active();
    release.resolve(
      Response.json(heldGateway, { headers: { "Cache-Control": "no-store" } }),
    );
    const response = yield* Fiber.join(pending);
    expect(signalled).toBe(true);
    expect(closed).toBe(true);
    expect(yield* Effect.promise(() => response.text())).not.toContain(
      heldGateway.incidentEvidence,
    );
  }).pipe(Effect.runPromise);
});

test.each([403, 409])(
  "a failed cancellation preserves the namespace refusal %i",
  (status) =>
    Effect.gen(function* () {
      const { bindings } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      let closed = false;
      bindings.ENVIRONMENTS = {
        getByName: () => ({
          fetch: () =>
            Promise.resolve(
              new Response(
                new ReadableStream({
                  cancel() {
                    closed = !window.active();
                    return Promise.reject(new Error("private cancellation"));
                  },
                }),
                { status },
              ),
            ),
        }),
      };
      const reply = yield* handle(request(encode(get)), bindings);
      expect(closed).toBe(true);
      expect(yield* Effect.promise(() => reply.json())).toMatchObject({
        error: { code: status === 403 ? -32003 : -32009 },
      });
    }).pipe(Effect.runPromise),
);

test("held MCP treats a non-byte request as malformed input", () =>
  Effect.gen(function* () {
    const { bindings, inputs } = environmentSite();
    const window = heldWindow(yield* Clock.Clock);
    Object.assign(bindings, { [recoveryReader]: window });
    const input = request(encode(get));
    Object.defineProperty(input, "body", {
      value: new ReadableStream<Uint16Array>({
        start(controller) {
          controller.enqueue(
            Uint16Array.from(new TextEncoder().encode(encode(get))),
          );
          controller.close();
        },
      }),
    });
    expect((yield* handle(input, bindings)).status).toBe(400);
    expect(inputs).toEqual([]);
    expect(window.active()).toBe(false);
  }).pipe(Effect.runPromise));

test.each(["fiber", "synchronous abort"])(
  "interrupting before namespace headers waits for late body cancellation (%s)",
  (mode) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const { bindings } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const waiting = yield* Latch.make();
      const aborted = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const release = Promise.withResolvers<Response>();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      let pulls = 0;
      bindings.ENVIRONMENTS = {
        getByName: () => ({
          fetch(input) {
            input.signal.addEventListener(
              "abort",
              () => {
                aborted.openUnsafe();
              },
              { once: true },
            );
            if (mode === "synchronous abort") caller.abort();
            waiting.openUnsafe();
            return release.promise;
          },
        }),
      };
      const incoming = new Request(request(encode(get)), {
        signal: caller.signal,
      });
      const run =
        mode === "fiber"
          ? handle
          : gatewayHandler((...args) =>
              Effect.yieldNow.pipe(Effect.andThen(trackedAccess(...args))),
            );
      const pending = yield* run(incoming, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      const stopping = yield* (
        mode === "fiber"
          ? Fiber.interrupt(pending)
          : Fiber.join(pending).pipe(Effect.asVoid)
      ).pipe(Effect.ensuring(aborted.open), Effect.forkChild);
      yield* aborted.await;
      const body = new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            pulls++;
            controller.close();
          },
          cancel() {
            closed = !window.active();
            cancelling.openUnsafe();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const reply = new Response(null, {
        headers: {
          "content-type": "application/json",
          "cache-control": "no-store",
        },
      });
      Object.defineProperty(reply, "body", { value: body });
      release.resolve(reply);
      yield* cancelling.await.pipe(Effect.timeoutOption("1 second"));
      const blocked = pending.pollUnsafe() === undefined;
      finish.resolve();
      yield* Fiber.join(stopping);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      expect(pulls).toBe(0);
    }).pipe(Effect.runPromise);
  },
);

test.each(["mcp", "project"])(
  "held %s redacts a cancellation rejection following request overflow",
  (path) =>
    Effect.gen(function* () {
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const input = new Request("https://example.org/p/" + path, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "Content-Length": "1",
          "X-Laranja-Command": "1",
          "Cf-Access-Jwt-Assertion": owner,
        },
      });
      let closed = false;
      Object.defineProperty(input, "body", {
        value: new ReadableStream<Uint8Array>({
          start(controller) {
            controller.enqueue(new Uint8Array(16385));
          },
          cancel() {
            closed = !window.active();
            return Promise.reject(new Error("private diagnostic"));
          },
        }),
      });
      const result = yield* handle(input, bindings);
      expect(closed).toBe(true);
      expect(inputs).toEqual([]);
      expect(result.status).toBe(path === "mcp" ? 413 : 400);
      expect(result.body).toBeNull();
    }).pipe(Effect.runPromise),
);

test.each([true, false])(
  "HTTP abort joins namespace cancellation (inside first pull %s)",
  (duringPull) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const { bindings } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const waiting = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      const body = new ReadableStream<Uint8Array>(
        {
          start(controller) {
            if (!duringPull)
              controller.enqueue(new TextEncoder().encode(encode(heldGateway)));
          },
          pull(controller) {
            if (duringPull) caller.abort();
            waiting.openUnsafe();
            return finish.promise.then(() => {
              if (!closed) controller.close();
            });
          },
          cancel() {
            closed = !window.active();
            cancelling.openUnsafe();
            return finish.promise;
          },
        },
        { highWaterMark: 0 },
      );
      const response = new Response(null, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
      Object.defineProperty(response, "body", { value: body });
      bindings.ENVIRONMENTS = {
        getByName: () => ({ fetch: () => Promise.resolve(response) }),
      };
      const input = new Request(request(encode(get)), {
        signal: caller.signal,
      });
      const reader = yield* handle(input, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      if (!duringPull) caller.abort();
      yield* cancelling.await.pipe(Effect.timeoutOption("1 second"));
      const blocked = reader.pollUnsafe() === undefined;
      finish.resolve();
      const result = yield* Fiber.join(reader);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      expect(yield* Effect.promise(() => result.text())).not.toContain(
        heldGateway.incidentEvidence,
      );
    }).pipe(Effect.runPromise);
  },
);

test.each([
  ["Pipeline marker", 403],
  ["length", 400],
  ["media type", 415],
  ["route", 403],
  ["aborted", 503],
  ["invalid window", 503],
  ["interrupt", 0],
  ["interrupt during cancellation", 0],
] as const)(
  "a held request rejected before reading joins cancellation after closing the window (%s)",
  (fault, status) =>
    Effect.gen(function* () {
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, {
        [recoveryReader]:
          fault === "invalid window"
            ? { ...window, timeout: undefined }
            : window,
      });
      const waiting = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      let pulls = 0;
      let cancelled = 0;
      const input = new Request(
        "https://example.org/p/" +
          (fault === "route"
            ? "other"
            : fault === "length" || fault === "Pipeline marker"
              ? "project"
              : "mcp"),
        {
          method: "POST",
          headers: {
            "Content-Type":
              fault === "media type" ||
              fault === "interrupt during cancellation"
                ? "text/plain"
                : "application/json",
            "Content-Length": "16385",
            ...(fault === "Pipeline marker" && { [pipelineMarker]: "1" }),
            "X-Laranja-Command": "1",
            "Cf-Access-Jwt-Assertion": owner,
          },
          ...(fault === "aborted" && { signal: AbortSignal.abort() }),
        },
      );
      Object.defineProperty(input, "body", {
        value: new ReadableStream<Uint8Array>(
          {
            pull(controller) {
              pulls++;
              controller.close();
            },
            cancel() {
              cancelled++;
              closed = !window.active();
              cancelling.openUnsafe();
              return finish.promise;
            },
          },
          { highWaterMark: 0 },
        ),
      });
      const run =
        fault === "interrupt"
          ? gatewayHandler(() =>
              waiting.open.pipe(Effect.andThen(Effect.never)),
            )
          : handle;
      const reader = yield* run(input, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.ensuring(cancelling.open),
        Effect.forkChild,
      );
      if (fault === "interrupt") {
        yield* waiting.await;
        yield* Fiber.interrupt(reader).pipe(Effect.forkChild);
      }
      yield* cancelling.await;
      if (fault === "interrupt during cancellation") {
        yield* Fiber.interrupt(reader).pipe(Effect.forkChild);
        yield* Effect.yieldNow;
      }
      const blocked = reader.pollUnsafe() === undefined;
      if (cancelled) finish.reject(new Error("private cancellation"));
      else finish.resolve();
      const exit = yield* Fiber.await(reader);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      expect(cancelled).toBe(1);
      expect(pulls).toBe(0);
      expect(inputs).toEqual([]);
      if (status === 0) {
        expect(
          exit._tag === "Failure" && Cause.hasInterruptsOnly(exit.cause),
        ).toBe(true);
      } else {
        const result = yield* Fiber.join(reader);
        expect(result.status).toBe(status);
        expect(result.body).toBeNull();
      }
    }).pipe(Effect.runPromise),
);

test.each(["length", "prototype", "inherited length"])(
  "the namespace refuses a valid record hidden in a chunk with a forged %s",
  (fault) =>
    Effect.gen(function* () {
      const { bindings } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const bytes = new TextEncoder().encode(encode(heldGateway));
      let touched = false;
      class Shadow extends Uint8Array {
        override get length() {
          touched = true;
          return 0;
        }
      }
      const chunk =
        fault === "inherited length"
          ? new Shadow(bytes)
          : fault === "length"
            ? Uint8Array.from([...bytes, 33])
            : Uint16Array.from(bytes, (byte) => byte + 256);
      if (fault === "length")
        Object.defineProperties(chunk, {
          length: { value: bytes.length },
          byteLength: { value: bytes.length },
        });
      else if (fault === "prototype")
        Object.setPrototypeOf(chunk, Uint8Array.prototype);
      const reply = new Response(null, {
        headers: {
          "Content-Type": "application/json",
          "Cache-Control": "no-store",
        },
      });
      Object.defineProperty(reply, "body", {
        value: new ReadableStream({
          start(controller) {
            controller.enqueue(chunk);
            controller.close();
          },
        }),
      });
      bindings.ENVIRONMENTS = {
        getByName: () => ({ fetch: () => Promise.resolve(reply) }),
      };
      const output = yield* handle(request(encode(get)), bindings);
      expect(touched).toBe(false);
      expect(window.active()).toBe(false);
      expect(yield* Effect.promise(() => output.text())).not.toContain(
        heldGateway.incidentEvidence,
      );
    }).pipe(Effect.runPromise),
);

test.each(["locked", "disturbed"])(
  "ordinary stdio retains cancel or revoke on a discarded %s response",
  (fault) =>
    Effect.gen(function* () {
      let cancelled = 0;
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new Uint8Array([0]));
        },
        cancel() {
          cancelled++;
        },
      });
      const reply = new Response(body, { status: 500 });
      const reader = body.getReader();
      if (fault === "disturbed") {
        yield* Effect.promise(() => reader.read());
        reader.releaseLock();
      }
      const result = yield* client(() => reply);
      if (fault === "locked") reader.releaseLock();
      expect(result.calls).toHaveLength(fault === "locked" ? 2 : 3);
      expect(cancelled).toBe(fault === "locked" ? 0 : 1);
      expect(encode(result.output)).not.toContain("structuredContent");
    }).pipe(Effect.runPromise),
);

test.each(["authorization", "input"])(
  "an HTTP abort during %s joins held input cancellation immediately",
  (fault) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const waiting = yield* Latch.make();
      const cancelling = yield* Latch.make();
      const finish = Promise.withResolvers<void>();
      let closed = false;
      const input = new Request(request(encode(get)), {
        signal: caller.signal,
      });
      Object.defineProperty(input, "body", {
        value: new ReadableStream<Uint8Array>(
          {
            pull() {
              waiting.openUnsafe();
            },
            cancel() {
              closed = !window.active();
              cancelling.openUnsafe();
              return finish.promise;
            },
          },
          { highWaterMark: 0 },
        ),
      });
      const run =
        fault === "authorization"
          ? gatewayHandler(() =>
              waiting.open.pipe(Effect.andThen(Effect.never)),
            )
          : handle;
      const pending = yield* run(input, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      caller.abort();
      const immediate = !window.active();
      const seen = yield* cancelling.await.pipe(
        Effect.timeoutOption("1 second"),
      );
      const blocked = pending.pollUnsafe() === undefined;
      finish.resolve();
      if (seen._tag === "None") yield* Fiber.interrupt(pending);
      expect(seen._tag).toBe("Some");
      expect(immediate).toBe(true);
      expect(closed).toBe(true);
      expect(blocked).toBe(true);
      expect((yield* Fiber.join(pending)).status).toBe(503);
      expect(inputs).toEqual([]);
    }).pipe(Effect.runPromise);
  },
);

test.each([true, false])(
  "the recovery gateway removes its abort watcher after completion (success %s)",
  (success) =>
    Effect.gen(function* () {
      const { bindings } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      let during = 0;
      if (success)
        bindings.ENVIRONMENTS = {
          getByName: () => ({
            fetch: () => {
              during = getEventListeners(input.signal, "abort").length;
              return Promise.resolve(
                Response.json(heldGateway, {
                  headers: { "Cache-Control": "no-store" },
                }),
              );
            },
          }),
        };
      const input = request(encode(get));
      const before = getEventListeners(input.signal, "abort");
      yield* handle(input, bindings);
      expect(window.active()).toBe(success);
      if (success) expect(during).toBeGreaterThan(before.length);
      expect(getEventListeners(input.signal, "abort")).toEqual(before);
    }).pipe(Effect.runPromise),
);

test("bounded reads do not invoke chunk accessors or prototype traps", () => {
  const output = new Uint8Array(3);
  const bytes = new Uint8Array([1, 2, 3]);
  let touched = 0;
  Object.setPrototypeOf(
    bytes,
    new Proxy(Uint8Array.prototype, {
      getPrototypeOf() {
        touched++;
        return Uint8Array.prototype;
      },
      get() {
        touched++;
        throw new Error("private getter");
      },
    }),
  );
  expect(copyChunk(output, 0, bytes)).toBe("invalid");
  expect(output).toEqual(new Uint8Array(3));
  const buffer = Buffer.from([9, 3, 2, 1, 9]).subarray(1, 4);
  expect(copyChunk(output, 0, buffer)).toBe(3);
  expect(output).toEqual(new Uint8Array([3, 2, 1]));
  Object.defineProperty(buffer, "length", {
    get() {
      touched++;
      return 3;
    },
  });
  expect(copyChunk(output, 0, buffer)).toBe("invalid");
  expect(touched).toBe(0);
});

test.each(["abort", "synchronous abort", "interrupt"])(
  "held authorization closes immediately but joins a pending signing-key lookup (%s)",
  (fault) => {
    const caller = new AbortController();
    return Effect.gen(function* () {
      const { bindings, inputs } = environmentSite();
      const window = heldWindow(yield* Clock.Clock);
      Object.assign(bindings, { [recoveryReader]: window });
      const waiting = yield* Latch.make();
      const keys = Promise.withResolvers<Response>();
      const run = gatewayHandler(
        verifier({
          [customFetch]: () => {
            if (fault === "synchronous abort") caller.abort();
            waiting.openUnsafe();
            return keys.promise;
          },
        }),
      );
      const incoming = new Request(request(encode(get)), {
        signal: caller.signal,
      });
      const pending = yield* run(incoming, bindings).pipe(
        Effect.ensuring(waiting.open),
        Effect.forkChild,
      );
      yield* waiting.await;
      if (fault === "abort") caller.abort();
      if (fault === "interrupt")
        yield* Fiber.interrupt(pending).pipe(Effect.forkChild);
      else expect(window.active()).toBe(false);
      yield* Effect.sleep("1 millis");
      const closed = !window.active();
      const joined = pending.pollUnsafe() === undefined;
      keys.resolve(Response.json(signingKeys));
      const result = yield* Fiber.await(pending);
      expect(closed).toBe(true);
      expect(joined).toBe(true);
      if (fault === "interrupt")
        expect(
          result._tag === "Failure" && Cause.hasInterruptsOnly(result.cause),
        ).toBe(true);
      else expect(result._tag === "Success" && result.value.status).toBe(503);
      expect(inputs).toEqual([]);
      expect(window.active()).toBe(false);
    }).pipe(Effect.runPromise);
  },
);
