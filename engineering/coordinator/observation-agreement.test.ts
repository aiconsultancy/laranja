import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { identities } from "./identity-fixture.ts";
import { probeWindow } from "./observation-fixture.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import { type Keys, success } from "./selected-fixture.ts";
import { access, human, observer, runner, scope } from "./signed-fixture.ts";
import { site } from "./static-fixture.ts";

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
  expect(
    yield* Effect.flip(probeWindow(live, () => previous.html, 15)),
  ).toMatchObject({
    phase: "release",
  });
  const observation = scope + "/observation";
  const control = yield* host.control;
  expect(yield* Effect.promise(() => control.head(observation))).toBeNull();
  expect(yield* view).toEqual(pending);
  expect(yield* status).toEqual(delivered);

  const staleSamples = 3;
  const report = yield* probeWindow(
    live,
    (sample) => (sample < staleSamples ? previous.html : html),
    staleSamples + 4,
  );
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
        const keys = yield* identities();
        yield* withRuntime((host) => exercise(host, keys), keys.jwks);
      }),
    ),
  30_000,
);
