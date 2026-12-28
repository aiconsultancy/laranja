import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { Origin } from "../src/hosts/cloud.ts";
import { bundleDigest, hash } from "../src/hosts/import-site.ts";
import { ObservationView } from "../src/hosts/observation.ts";
import { inspectGeneration, probeSite } from "../src/hosts/site-probe.ts";

const origin = Origin.make("https://site.example.org");
const html = new TextEncoder().encode("current");
const previous = new TextEncoder().encode("previous");
const other = new TextEncoder().encode("other");
const css = new TextEncoder().encode("body {}");
const expected = bundleDigest(html, css);
const startedAt = 100_000;
const view = Schema.decodeSync(ObservationView)({
  origin,
  current: expected,
  generation: 1,
  target: hash("scope"),
  canReport: true,
  reason: "missing",
  status: "unknown",
  nextAction: "probe",
  incidents: [],
});
const response = (status: number, body: Uint8Array, generation = "1") =>
  Effect.succeed({
    status,
    headers: { "x-laranja-generation": generation },
    stream: Stream.make(body),
  });

const finish = <A, E, R>(probe: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* TestClock.setTime(startedAt);
    const fiber = yield* probe.pipe(Effect.forkChild);
    yield* TestClock.adjust("30 seconds");
    return yield* Fiber.join(fiber);
  }).pipe(Effect.provide(TestClock.layer()));

test("a probe reports the exact observed files and deployment identity, including an optional stylesheet", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const style of [css, null]) {
        const urls: string[] = [];
        const client = {
          get: (url: string) => {
            urls.push(url);
            return url.endsWith("/")
              ? response(200, html)
              : style
                ? response(200, style)
                : response(404, html);
          },
        };
        const digest = bundleDigest(html, style);
        const result = yield* finish(
          probeSite(client, origin, { ...view, current: digest }),
        );
        expect(urls).toEqual(
          Array.from({ length: 5 }, () => [
            origin + "/",
            origin + "/styles.css",
          ]).flat(),
        );
        expect(result.result).toEqual({
          kind: "served",
          digest,
        });
        expect(result.target).toBe(view.target);
        expect(result.generation).toBe(view.generation);
        expect(result.current).toBe(digest);
        expect(Number(result.measuredAt)).toBe(startedAt + 5000);
      }
    }),
  ));

test("a missing page, upstream failure and lost observation have distinct reports", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const status of [404, 500]) {
        const reply = yield* finish(
          probeSite({ get: () => response(status, html) }, origin, view),
        );
        expect(reply.result.kind).toBe("failed");
        if (reply.result.kind === "failed")
          expect(Number(reply.result.status)).toBe(status);
      }
      const failedCss = yield* finish(
        probeSite(
          {
            get: (url) =>
              url.endsWith("/") ? response(200, html) : response(503, css),
          },
          origin,
          view,
        ),
      );
      expect(failedCss.result.kind).toBe("failed");
      if (failedCss.result.kind === "failed")
        expect(Number(failedCss.result.status)).toBe(503);
      expect(Number(failedCss.measuredAt)).toBe(startedAt + 15 * 1250);
      const headerless = yield* finish(
        probeSite(
          {
            get: () =>
              Effect.succeed({ status: 503, stream: Stream.make(html) }),
          },
          origin,
          view,
        ),
      );
      expect(headerless.result.kind).toBe("failed");
      for (const reply of [
        response(302, html),
        response(200, html, "2"),
        response(503, html, "2"),
        Effect.fail("network"),
        response(200, new Uint8Array(2 * 1024 * 1024 + 1)),
        Effect.succeed({
          status: 200,
          headers: { "x-laranja-generation": "1" },
          stream: Stream.fail("interrupted body"),
        }),
      ]) {
        expect(
          (yield* finish(probeSite({ get: () => reply }, origin, view))).result
            .kind,
        ).toBe("unreachable");
      }
    }),
  ));

test("a matching page with stale absence of the stylesheet cannot prove the release generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* finish(
        probeSite(
          {
            get: (url) =>
              url.endsWith("/") ? response(200, html) : response(404, css, "2"),
          },
          origin,
          view,
        ),
      );
      expect(result.result.kind).toBe("unreachable");
    }),
  ));

test.each([
  {
    name: "previous HTML under the expected generation",
    pages: [response(200, previous), response(200, previous)],
  },
  { name: "an older generation", pages: [response(200, html, "0")] },
  {
    name: "a different digest after four consecutive matches",
    pages: [
      ...Array.from({ length: 4 }, () => response(200, html)),
      response(200, previous),
    ],
  },
  { name: "a transient 404", pages: [response(404, html)] },
])("the probe waits for agreement after $name", ({ pages }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const samples: number[] = [];
      const result = yield* finish(
        probeSite(
          {
            get: (url) =>
              Effect.gen(function* () {
                if (!url.endsWith("/"))
                  return yield* response(200, css).pipe(Effect.delay(100));
                const next = pages[samples.length] ?? response(200, html);
                samples.push(yield* Clock.currentTimeMillis);
                return yield* next;
              }),
          },
          origin,
          view,
        ),
      );
      expect(result.result).toEqual({ kind: "served", digest: expected });
      expect(samples).toHaveLength(pages.length + 5);
      expect(samples.at(-1)).toBe(Number(result.measuredAt));
      expect(samples[0]).toBe(startedAt);
      expect(samples.at(-1)).toBeGreaterThan(startedAt + 5000);
    }),
  ),
);

test.each([
  {
    name: "alternating wrong content",
    page: (sample: number) => (sample % 2 ? previous : other),
  },
  {
    name: "a different last sample after fifteen wrong bundles",
    page: (sample: number) => (sample === 15 ? other : previous),
  },
  {
    name: "new bytes followed by old bytes",
    page: (sample: number) => (sample === 0 ? html : previous),
  },
  {
    name: "a late generation that still serves the previous bytes",
    page: () => previous,
    generation: (sample: number) => (sample < 11 ? "0" : "1"),
  },
  {
    name: "the same wrong bytes in every sample",
    page: () => previous,
    digest: bundleDigest(previous, css),
  },
])(
  "the probe exhausts the request budget for $name",
  ({ page, generation, digest }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        let samples = 0;
        let requests = 0;
        const client = {
          get: (url: string) => {
            requests++;
            if (!url.endsWith("/")) return response(200, css);
            const sample = samples++;
            return response(200, page(sample), generation?.(sample));
          },
        };
        const result = yield* finish(probeSite(client, origin, view));
        expect(samples).toBe(16);
        expect(requests).toBeLessThanOrEqual(32);
        expect(Number(result.measuredAt)).toBe(startedAt + 15 * 1250);
        expect(result.result).toEqual(
          digest ? { kind: "served", digest } : { kind: "unreachable" },
        );
        samples = 0;
        const refused = yield* inspectGeneration(
          client,
          origin,
          view.generation,
          expected,
        ).pipe(Effect.flip, finish);
        expect(refused.phase).toBe("release");
        expect(samples).toBe(16);
        samples = 0;
        const confirm = inspectGeneration(
          client,
          origin,
          view.generation,
          expected,
          bundleDigest(previous, css),
        );
        if (digest) {
          expect(yield* finish(confirm)).toMatchObject({
            observedAt: startedAt + 15 * 1250,
            healthy: false,
          });
        } else {
          expect((yield* confirm.pipe(Effect.flip, finish)).phase).toBe(
            "release",
          );
        }
        expect(samples).toBe(16);
      }),
    ),
);

test("a hung origin is interrupted after ten seconds per sample and opens no late sample", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedAt);
      const samples: number[] = [];
      const ended: number[] = [];
      const probe = yield* probeSite(
        {
          get: () =>
            Effect.gen(function* () {
              samples.push(yield* Clock.currentTimeMillis);
              return yield* Effect.never.pipe(
                Effect.ensuring(
                  Clock.currentTimeMillis.pipe(
                    Effect.map((time) => ended.push(time)),
                  ),
                ),
              );
            }),
        },
        origin,
        view,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      expect(ended).toEqual([110_000, 120_000]);
      expect(samples).toEqual([100_000, 110_000]);
      const result = yield* Fiber.join(probe);
      expect(result.result.kind).toBe("unreachable");
      expect(Number(result.measuredAt)).toBe(110_000);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test.each([
  { name: "the release", page: html },
  { name: "the same wrong bytes", page: previous },
])("a slow site still yields a conclusive report for $name", ({ page }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      let samples = 0;
      const result = yield* finish(
        probeSite(
          {
            get: (url) => {
              const isPage = url.endsWith("/");
              if (isPage) samples++;
              return response(200, isPage ? page : css).pipe(
                Effect.delay("2 seconds"),
              );
            },
          },
          origin,
          view,
        ),
      );
      expect(samples).toBe(5);
      expect(result.result).toEqual({
        kind: "served",
        digest: bundleDigest(page, css),
      });
      expect(Number(result.measuredAt)).toBe(startedAt + 4 * 4000);
    }),
  ),
);

test("a hang in the last permitted sample still ends inside the transport limit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(startedAt);
      let samples = 0;
      const probe = yield* probeSite(
        {
          get: (url) => {
            if (!url.endsWith("/")) return response(200, css);
            return ++samples === 16 ? Effect.never : response(200, previous);
          },
        },
        origin,
        view,
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust(28_749);
      expect(probe.pollUnsafe()).toBeUndefined();
      yield* TestClock.adjust(1);
      const result = yield* Fiber.join(probe);
      expect(samples).toBe(16);
      expect(result.result.kind).toBe("unreachable");
      expect(Number(result.measuredAt)).toBe(startedAt + 15 * 1250);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test.each([
  {
    name: "forward",
    step: 14_000,
    movesAfter: 5,
    agreesAfter: 8,
    expectedResult: { kind: "served", digest: expected },
  },
  {
    name: "back",
    step: -6000,
    movesAfter: 14,
    agreesAfter: 14,
    expectedResult: { kind: "unreachable" },
  },
])(
  "moving the wall clock $name cannot change the sampling window",
  ({ step, movesAfter, agreesAfter, expectedResult }) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(startedAt);
        let samples = 0;
        const wall = yield* Clock.clockWith((clock) => {
          const now = () =>
            clock.currentTimeMillisUnsafe() + (samples > movesAfter ? step : 0);
          const nanos = () => BigInt(now()) * 1_000_000n;
          return Effect.succeed<Clock.Clock>({
            currentTimeMillisUnsafe: now,
            currentTimeMillis: Effect.sync(now),
            currentTimeNanosUnsafe: nanos,
            currentTimeNanos: Effect.sync(nanos),
            monotonicTimeNanosUnsafe: () => clock.monotonicTimeNanosUnsafe(),
            monotonicTimeNanos: clock.monotonicTimeNanos,
            sleep: (duration) => clock.sleep(duration),
          });
        });
        const probe = yield* probeSite(
          {
            get: (url) =>
              url.endsWith("/")
                ? response(200, samples++ < agreesAfter ? previous : html)
                : response(200, css),
          },
          origin,
          view,
        ).pipe(Effect.provideService(Clock.Clock, wall), Effect.forkChild);
        yield* TestClock.adjust("30 seconds");
        const result = yield* Fiber.join(probe);
        const taken = Math.min(agreesAfter + 5, 16);
        expect(samples).toBe(taken);
        expect(result.result).toEqual(expectedResult);
        expect(Number(result.measuredAt)).toBe(
          startedAt + (taken - 1) * 1250 + step,
        );
      }).pipe(Effect.provide(TestClock.layer())),
    ),
);

test("an unauthorised probe refuses before network access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const denied = yield* Effect.flip(
        probeSite({ get: () => Effect.die("unexpected request") }, origin, {
          ...view,
          canReport: false,
        }),
      );
      expect(denied.phase).toBe("release");
    }),
  ));

test("a mismatch confirmation requires the exact wrong bundle and a complete, consistent window", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const wrong = bundleDigest(previous, css);
      const invalid = inspectGeneration(
        { get: () => Effect.die("unexpected network call") },
        origin,
        view.generation,
        expected,
        expected,
      );
      expect((yield* Effect.flip(invalid)).phase).toBe("release");
      for (const page of [
        response(200, previous).pipe(Effect.delay("5 seconds")),
        response(200, html),
        response(200, other),
        response(503, previous),
        response(200, previous, "2"),
        Effect.never,
      ]) {
        const probe = inspectGeneration(
          { get: (url) => (url.endsWith("/") ? page : response(200, css)) },
          origin,
          view.generation,
          expected,
          wrong,
        );
        expect((yield* probe.pipe(Effect.flip, finish)).phase).toBe("release");
      }
    }),
  ));
