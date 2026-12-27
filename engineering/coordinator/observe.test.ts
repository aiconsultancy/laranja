import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { ObservationInput } from "../../src/hosts/observation.ts";
import { PlanError } from "../../src/preview-plan/index.ts";
import { Ticket } from "../../src/release/index.ts";
import { Report } from "./authority.ts";
import { measureApplied } from "./observe.ts";

const digest = Ticket.fields.artifactDigest.make("a".repeat(64));
const measuredAt = ObservationInput.fields.measuredAt.make(1000);
const input = [
  "https://site.example.org",
  "demo/web/production",
  "service:observer.access",
] as const;
const target = {
  scope: input[1],
  generation: 3,
  operation: "restore",
  plan: {
    kind: "static" as const,
    release: digest,
    id: "b".repeat(64),
    evidence: "c".repeat(64),
  },
};
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
test("the independent probe binds its configured site and service to the applied execution", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const text = yield* json(target);
      const result = yield* measureApplied(
        input,
        text,
        (origin, generation, expected) => {
          expect(String(origin)).toBe(input[0]);
          expect(Number(generation)).toBe(3);
          expect(expected).toBe(digest);
          return Effect.succeed({ digest, measuredAt });
        },
      );
      expect(yield* Schema.encodeEffect(Report)(result)).toEqual({
        target,
        observer: input[2],
        observedAt: 1000,
        healthy: true,
      });
      expect(Schema.is(Report)(result)).toBe(true);
      const wrong = yield* measureApplied(input, text, () =>
        Effect.succeed({
          digest: Ticket.fields.artifactDigest.make("d".repeat(64)),
          measuredAt,
        }),
      );
      expect(wrong.healthy).toBe(false);
    }),
  ));
test("an inconclusive inspection yields no observation report", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const result = yield* Effect.flip(
        measureApplied(input, yield* json(target), () =>
          Effect.fail(PlanError.make({ phase: "release" })),
        ),
      );
      expect(result).toEqual(PlanError.make({ phase: "release" }));
    }),
  ));
test("a foreign, unverified or malformed target cannot direct the observer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const denied = () => Effect.die("unexpected network call");
      for (const bad of [
        { ...target, scope: "demo/web/staging" },
        { ...target, generation: 0 },
        { ...target, url: "https://other.example.org" },
        { ...target, plan: { ...target.plan, evidence: undefined } },
        { ...target, plan: { ...target.plan, release: "other" } },
      ]) {
        yield* Effect.flip(measureApplied(input, yield* json(bad), denied));
      }
      for (const config of [
        ["http://site.example.org", ...input.slice(1)],
        [...input.slice(0, 2), "user:admin"],
        input.slice(1),
        [...input, "extra"],
      ]) {
        yield* Effect.flip(measureApplied(config, yield* json(target), denied));
      }
    }),
  ));
