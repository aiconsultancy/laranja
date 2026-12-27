import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { Origin } from "../src/hosts/cloud.ts";
import { bundleDigest, hash } from "../src/hosts/import-site.ts";
import { ObservationView } from "../src/hosts/observation.ts";
import { probeSite } from "../src/hosts/site-probe.ts";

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
    name: "new bytes followed by old bytes",
    page: (sample: number) => (sample === 0 ? html : previous),
  },
  {
    name: "stable wrong bytes",
    page: () => previous,
    digest: bundleDigest(previous, css),
  },
])("the probe exhausts the request budget for $name", ({ page, digest }) =>
  Effect.runPromise(
    Effect.gen(function* () {
      let samples = 0;
      let requests = 0;
      const result = yield* finish(
        probeSite(
          {
            get: (url) => {
              requests++;
              return url.endsWith("/")
                ? response(200, page(samples++))
                : response(200, css);
            },
          },
          origin,
          view,
        ),
      );
      expect(samples).toBe(16);
      expect(requests).toBe(32);
      expect(Number(result.measuredAt)).toBe(startedAt + 15 * 1250);
      expect(result.result).toEqual(
        digest ? { kind: "served", digest } : { kind: "unreachable" },
      );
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
      expect(ended).toEqual([110_000, 121_250]);
      expect(samples).toEqual([100_000, 111_250]);
      const result = yield* Fiber.join(probe);
      expect(result.result.kind).toBe("unreachable");
      expect(Number(result.measuredAt)).toBe(111_250);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a slow site that keeps serving the same wrong bytes still yields a conclusive report", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let samples = 0;
      const result = yield* finish(
        probeSite(
          {
            get: (url) => {
              const page = url.endsWith("/");
              if (page) samples++;
              return response(200, page ? previous : css).pipe(
                Effect.delay("1 second"),
              );
            },
          },
          origin,
          view,
        ),
      );
      expect(samples).toBe(6);
      expect(result.result).toEqual({
        kind: "served",
        digest: bundleDigest(previous, css),
      });
      expect(Number(result.measuredAt)).toBe(startedAt + 5 * 3250);
    }),
  ));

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
