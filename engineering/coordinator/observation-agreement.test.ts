import { expect, test } from "bun:test";

import { Clock, Effect, Fiber, Schema, Stream } from "effect";
import { TestClock } from "effect/testing";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { inspectGeneration } from "../../src/hosts/site-probe.ts";
import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { identities } from "./identity-fixture.ts";
import { measureApplied } from "./observe.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import { type Keys, success } from "./selected-fixture.ts";
import { access, human, observer, runner, scope } from "./signed-fixture.ts";
import { site } from "./static-fixture.ts";

const staleSamples = 3;
// Workerd keeps real time. Open the window early enough that the fifth match
// after the stale samples starts now, then rejoin real time for signed calls.
const leadMillis = (staleSamples + 4) * 1250;
const rejoin = (lead = 0) =>
  TestClock.withLive(Clock.currentTimeMillis).pipe(
    Effect.flatMap((now) => TestClock.setTime(now - lead)),
  );

const exercise = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { approve, accepted, configure, html, post, put, rules, run, target } =
    yield* access(host, keys);
  yield* approve;
  yield* accepted(runner, "Start", "executing");
  yield* success(yield* run(runner, "Deliver"));
  yield* configure({
    ...rules,
    policy: {
      ...rules.policy,
      changeScope: { organizationId: "example", projectId: "app" },
    },
  });
  const live = Target.make({
    ...target,
    generation: Target.fields.generation.make(1),
  });
  const view = post(human, {}, scope, undefined, "/_environment").pipe(
    Effect.flatMap(success),
    Effect.flatMap(Schema.decodeUnknownEffect(EnvironmentView)),
  );
  const pending = yield* view;
  expect(pending).toMatchObject({ phase: "executing", health: "unknown" });
  expect(pending.history.map(({ result }) => result)).toEqual([
    "executing",
    "approved",
    "reserved",
  ]);
  const namespace = yield* host.provider;
  const provider = namespace.get(namespace.idFromName(scope));
  const status = Effect.promise<unknown>(() =>
    provider
      .fetch("https://provider.test/")
      .then((response) => response.json()),
  );
  const delivered = yield* status;
  expect(delivered).toEqual({ attempts: 1, switches: 1, target: live });

  const previous = yield* site("previous release", Generation.make(0));
  const body = yield* Schema.encodeEffect(Schema.fromJsonString(Target))(live);
  const args = ["https://site.example.org", scope, observer];
  const measure = (stale: (sample: number) => boolean) =>
    Effect.gen(function* () {
      yield* rejoin(leadMillis);
      let samples = 0;
      const fiber = yield* measureApplied(
        args,
        body,
        (origin, generation, expected) =>
          inspectGeneration(
            {
              get: (url) => {
                const isPage = url === origin + "/";
                return Effect.succeed({
                  status: isPage ? 200 : 404,
                  headers: { "x-laranja-generation": String(live.generation) },
                  stream: isPage
                    ? Stream.make(stale(samples++) ? previous.html : html)
                    : Stream.empty,
                });
              },
            },
            origin,
            generation,
            expected,
          ),
      ).pipe(Effect.forkChild);
      yield* TestClock.adjust("30 seconds");
      yield* rejoin();
      return yield* Fiber.join(fiber);
    });

  expect(
    yield* Effect.flip(measure((sample) => sample % 2 === 0)),
  ).toMatchObject({
    phase: "release",
  });
  const observation = scope + "/observation";
  const control = yield* host.control;
  expect(yield* Effect.promise(() => control.head(observation))).toBeNull();
  expect(yield* view).toEqual(pending);
  expect(yield* status).toEqual(delivered);

  const report = yield* measure((sample) => sample < staleSamples);
  expect(report).toMatchObject({ healthy: true, observer, target: live });
  expect(yield* status).toEqual(delivered);
  yield* put(observation, report);
  expect(
    yield* success(yield* post(observer, { action: "Observe", target: live })),
  ).toMatchObject({ result: "verified", actor: observer });
  expect(yield* view).toMatchObject({
    phase: "idle",
    health: "healthy",
    observedAt: report.observedAt,
  });
  expect(yield* status).toEqual(delivered);
});

test(
  "public bytes must agree before the signed observer settles the delivered release",
  () =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* rejoin();
        const keys = yield* identities();
        yield* withRuntime((host) => exercise(host, keys), keys.jwks);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  30_000,
);
