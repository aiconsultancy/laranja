import { expect, test } from "bun:test";

import { Effect, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { Origin } from "../src/hosts/cloud.ts";
import { bundleDigest, hash } from "../src/hosts/import-site.ts";
import { ObservationView } from "../src/hosts/observation.ts";
import { probeSite } from "../src/hosts/site-probe.ts";

const origin = Origin.make("https://site.example.org");
const html = new TextEncoder().encode("first");
const css = new TextEncoder().encode("body {}");
const view = Schema.decodeSync(ObservationView)({
  origin,
  current: bundleDigest(html, css),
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
        const result = yield* probeSite(client, origin, view);
        expect(urls).toEqual([origin + "/", origin + "/styles.css"]);
        expect(result.result).toEqual({
          kind: "served",
          digest: bundleDigest(html, style),
        });
        expect(result.target).toBe(view.target);
        expect(result.generation).toBe(view.generation);
        expect(view.current).toBe(result.current);
      }
    }),
  ));

test("a missing page, upstream failure and lost observation have distinct reports", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const status of [404, 500]) {
        const reply = yield* probeSite(
          { get: () => response(status, html) },
          origin,
          view,
        );
        expect(reply.result.kind).toBe("failed");
        if (reply.result.kind === "failed")
          expect(Number(reply.result.status)).toBe(status);
      }
      const failedCss = yield* probeSite(
        {
          get: (url) =>
            url.endsWith("/") ? response(200, html) : response(503, css),
        },
        origin,
        view,
      );
      expect(failedCss.result.kind).toBe("failed");
      const headerless = yield* probeSite(
        {
          get: () => Effect.succeed({ status: 503, stream: Stream.make(html) }),
        },
        origin,
        view,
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
          (yield* probeSite({ get: () => reply }, origin, view)).result.kind,
        ).toBe("unreachable");
      }
    }),
  ));

test("a matching page with stale absence of the stylesheet cannot prove the release generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* probeSite(
        {
          get: (url) =>
            url.endsWith("/") ? response(200, html) : response(404, css, "2"),
        },
        origin,
        view,
      );
      expect(result.result.kind).toBe("unreachable");
    }),
  ));

test("observation is bounded in time and refuses an unauthorised probe before network access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(100000);
      const denied = yield* Effect.flip(
        probeSite({ get: () => Effect.die("unexpected request") }, origin, {
          ...view,
          canReport: false,
        }),
      );
      expect(denied.phase).toBe("release");
      const result = yield* Effect.all(
        [
          probeSite({ get: () => Effect.never }, origin, view),
          TestClock.adjust("12 seconds"),
        ],
        { concurrency: 2 },
      );
      expect(result[0].result.kind).toBe("unreachable");
    }).pipe(Effect.provide(TestClock.layer())),
  ));
