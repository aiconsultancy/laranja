import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { EventPage, readEvents } from "../src/hosts/change-events.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { WatchQuery, watchEvents } from "../src/hosts/watch-events.ts";
import { candidate, comparison } from "./hosted-client-fixture.ts";
import { fixture, policy, sign } from "./site-fixture.ts";

export type WaitContract<
  T extends Brand.Brand<"EventWaitSeconds"> = NonNullable<
    typeof WatchQuery.Type.waitSeconds
  >,
> = T;

const decode = Schema.decodeUnknownSync(WatchQuery, {
  onExcessProperty: "error",
});
const view = Schema.decodeUnknownSync(Comparison);
const initial = view({ ...comparison, streamId: "1".repeat(64), history: [] });
const { changeId } = initial.proposal;
const { pin } = initial.candidates[0];
const request = Effect.fn("test.watch")(function* (
  before: typeof Comparison.Type = initial,
  waitSeconds: number = 15,
) {
  const { cursor } = yield* readEvents(before, undefined);
  return yield* Schema.decodeEffect(WatchQuery)({
    changeId,
    after: cursor,
    waitSeconds,
  });
});

test("only whole waits within the watch budget round trip", () => {
  for (const waitSeconds of [0, 1, 15]) {
    const query = { changeId, waitSeconds };
    expect(Schema.encodeSync(WatchQuery)(decode(query))).toEqual(query);
  }
  for (const waitSeconds of [-1, 1.5, 16, "5", null])
    expect(() => decode({ changeId, waitSeconds })).toThrow();
});

test("first reads, changed views and zero-wait requests return immediately", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const current = yield* request();
      const start = yield* watchEvents(
        decode({ changeId, waitSeconds: 15 }),
        () => Effect.succeed(initial),
      );
      expect(start.mode).toBe("snapshot");
      expect(current.after).toEqual(start.cursor);
      const now = yield* watchEvents({ changeId, after: start.cursor }, () =>
        Effect.succeed(initial),
      );
      expect(now.mode).toBe("current");
      const gap = view({ ...initial, sequence: 3 });
      const reload = yield* watchEvents(current, () => Effect.succeed(gap));
      expect(reload.mode).toBe("snapshot");
      expect(reload.snapshot).toEqual(gap);
      expect(yield* Clock.currentTimeMillis).toBe(0);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("resume returns at the first new decision and stops reading", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const query = yield* request();
      const decision = {
        action: "approve",
        by: "user:owner",
        reportedBy: initial.reportedBy,
        sequence: 2,
        reason: "Checked the preview",
        candidateId: pin.candidateId,
        revision: pin.revision,
        generation: pin.generation,
      };
      const approved = view({ ...initial, sequence: 2, history: [decision] });
      const times: number[] = [];
      const worker = yield* watchEvents(query, (input) =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => {
            expect(input).toEqual({ changeId });
            times.push(now);
            return now < 1000 ? initial : approved;
          }),
        ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(15000);
      const page = yield* Fiber.join(worker);
      expect(times).toEqual([0, 5000]);
      expect(page.mode).toBe("decisions");
      expect(page.events).toEqual(approved.history ?? []);
      expect(yield* Schema.encodeEffect(EventPage)(page)).toEqual(page);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a ticket expiring during the wait replaces the view without advancing the sequence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const row = initial.candidates[0];
      const verified = view({
        ...initial,
        candidates: [
          {
            ...row,
            preview: {
              status: "verified",
              verifier: "service:verifier.access",
              ticket: {
                key: "a".repeat(32),
                artifactDigest: "b".repeat(64),
                expires: 2000,
              },
            },
          },
        ],
      });
      const expired = view({
        ...initial,
        candidates: [
          {
            ...row,
            preview: {
              status: "unavailable",
              reason: "preview-expired",
            },
          },
        ],
      });
      const query = yield* request(verified);
      const worker = yield* watchEvents(query, () =>
        Clock.currentTimeMillis.pipe(
          Effect.map((now) => (now < 2000 ? verified : expired)),
        ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(5000);
      const page = yield* Fiber.join(worker);
      expect(page.mode).toBe("snapshot");
      expect(page.snapshot).toEqual(expired);
      expect(page.cursor.sequence).toBe(verified.sequence);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("permission loss or a failed read aborts the watch without returning a cached snapshot", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const query = yield* request();
      for (const status of [403, 503]) {
        const denied = new Response(null, { status });
        let reads = 0;
        const worker = yield* watchEvents(query, () =>
          ++reads === 1 ? Effect.succeed(initial) : Effect.fail(denied),
        ).pipe(Effect.flip, Effect.forkChild);
        yield* TestClock.adjust(15000);
        expect(yield* Fiber.join(worker)).toBe(denied);
        expect(reads).toBe(2);
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("the wait budget bounds reads, checks once at expiry and cancels a stalled read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const wait of [0, 1, 15]) {
        const query = yield* request(initial, wait);
        const times: number[] = [];
        const worker = yield* watchEvents(query, () =>
          Clock.currentTimeMillis.pipe(
            Effect.map((now) => {
              times.push(now);
              return initial;
            }),
          ),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust(15000);
        expect((yield* Fiber.join(worker)).mode).toBe("current");
        expect(times.length).toBe(1 + Math.ceil(wait / 5));
        expect(times.at(-1)).toBe((times[0] ?? 0) + wait * 1000);
      }
      const stalled = yield* watchEvents(
        yield* request(),
        () => Effect.never,
      ).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust(20000);
      expect((yield* Fiber.join(stalled)).status).toBe(503);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("interruption leaves no delayed reader behind", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let reads = 0;
      const worker = yield* watchEvents(yield* request(), () => {
        reads++;
        return Effect.succeed(initial);
      }).pipe(Effect.forkChild);
      yield* TestClock.adjust(1000);
      yield* Fiber.interrupt(worker);
      expect(Exit.hasInterrupts(yield* Fiber.await(worker))).toBe(true);
      yield* TestClock.adjust(15000);
      expect(reads).toBe(1);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an MCP cursor resumed over HTTP loses access during the wait", async () => {
  const { call, env } = fixture();
  const { scope, proposal, proposalDigest } = comparison;
  const configured = { ...policy, changeScope: scope };
  env.ACCESS_POLICY = JSON.stringify(configured);
  const created = await call("/p/change", {
    action: "sync",
    expected: 0,
    change: {
      scope,
      changeId,
      proposals: [{ proposal, proposalDigest }],
      legacyImports: [],
      candidates: [candidate],
      evidence: [],
      selections: [],
    },
  });
  expect(created.status).toBe(200);
  const agent = await sign("");
  const name = "watch_change_events";
  const first = await call(
    "/p/mcp",
    {
      jsonrpc: "2.0",
      method: "tools/call",
      id: 1,
      params: { name, arguments: { changeId } },
    },
    agent,
    false,
  );
  const {
    result: { structuredContent: page },
  } = Schema.decodeUnknownSync(
    Schema.Struct({
      result: Schema.Struct({ structuredContent: EventPage }),
    }),
  )(await first.json());
  expect(page.mode).toBe("snapshot");
  const read = env.STORE.get.bind(env.STORE);
  let reads = 0;
  env.STORE.get = (key) => {
    if (key.startsWith("changes/")) {
      reads++;
      env.ACCESS_POLICY = JSON.stringify({
        ...configured,
        members: policy.members.filter(
          (m) => m.principal !== "service:bot.access",
        ),
      });
    }
    return read(key);
  };
  const response = await call(
    "/p/project",
    { name, arguments: { changeId, after: page.cursor, waitSeconds: 1 } },
    agent,
  );
  expect(reads).toBe(1);
  expect(response.status).toBe(403);
  expect(await response.text()).toBe("");
});

test("a disconnected transport stops its own pending watch", () => {
  const controller = new AbortController();
  return Effect.runPromise(
    Effect.gen(function* () {
      const result = watchEvents(
        yield* request(),
        () =>
          Effect.sync(() => controller.abort()).pipe(
            Effect.andThen(Effect.never),
          ),
        controller.signal,
      );
      const failure = yield* Effect.flip(result);
      expect(failure.status).toBe(499);
    }),
  );
});
