import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Generation } from "../../src/release/index.ts";
import { coordinator } from "./client.ts";
import { Target } from "./delivery.ts";
import { manifestKey, pointerKey } from "./desired.ts";
import { Scope } from "./environment.ts";
import { approve, observe, start } from "./fixture.ts";
import { Position, type HistoryRow } from "./journal.ts";
import { withRuntime, type CoordinatorRuntime } from "./runtime.ts";
import { history, site } from "./static-fixture.ts";

type IsPosition<T extends typeof Position.Type> = T;
export type PositionContract = IsPosition<(typeof HistoryRow.Type)["position"]>;

const prepare = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
  scope: typeof Scope.Type,
) {
  const { state, reserve } = yield* history();
  const client = coordinator(runtime, scope);
  const promotion = { ...reserve, scope };
  const generation = state.generation + 1;
  const target = {
    scope,
    operation: reserve.operation,
    generation,
    plan: reserve.plan,
  };
  expect(
    (yield* client.post({
      _tag: "Seed",
      scope,
      pointer: state,
      dispatch: "promotion",
    })).status,
  ).toBe(201);
  expect(yield* client.decide(promotion)).toMatchObject({ result: "reserved" });
  expect(
    yield* client.decide({
      ...promotion,
      actor: approve.actor,
      action: approve.action,
    }),
  ).toMatchObject({ result: "approved" });
  const execute = { ...promotion, actor: start.actor, action: start.action };
  expect(yield* client.decide(execute)).toMatchObject({
    result: "executing",
    generation,
  });
  const provider = Effect.gen(function* () {
    const response = yield* client.post({ _tag: "Provider" });
    expect(response.status).toBe(200);
    return yield* Effect.promise<unknown>(() => response.json());
  });
  const deliver = (stop?: "manifest" | "pointer" | "provider") =>
    client
      .post({ _tag: "Deliver", target, stop })
      .pipe(Effect.map((r) => r.status));
  return {
    client,
    promotion,
    target,
    provider,
    deliver,
    execute,
    observation: { ...observe, ...target },
  };
});

test(
  "Journal, R2 and a lost provider reply converge on one switch before independent observation",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const scope = Scope.make("example/demo/staging");
          const { client, target, provider, deliver, execute, observation } =
            yield* prepare(runtime, scope);
          yield* runtime.restart;
          expect((yield* client.send(observation)).status).toBe(409);
          expect(
            (yield* client.post({
              _tag: "Deliver",
              target: { ...target, operation: "different" },
            })).status,
          ).toBe(409);
          const expected = yield* Schema.decodeEffect(Target)(target);
          const manifest = manifestKey(expected);
          const bytes = yield* Schema.encodeEffect(
            Schema.fromJsonString(Target),
          )(expected);
          const pointer = pointerKey(scope);
          const stored = Effect.fnUntraced(function* (key: string) {
            const bucket = yield* runtime.bucket;
            const object = yield* Effect.promise(() => bucket.get(key));
            if (!object) return null;
            return yield* Effect.promise(() => object.text());
          });
          expect(yield* deliver("manifest")).toBe(503);
          yield* runtime.restart;
          expect(yield* stored(manifest)).toEqual(bytes);
          expect(yield* stored(pointer)).toBeNull();
          expect(yield* deliver("pointer")).toBe(503);
          expect(yield* provider).toEqual({
            target: null,
            attempts: 0,
            switches: 0,
          });
          yield* runtime.restart;
          expect(yield* stored(manifest)).toEqual(bytes);
          expect(yield* stored(pointer)).toEqual(bytes);
          expect(yield* deliver("provider")).toBe(503);
          yield* runtime.restart;
          expect(yield* stored(manifest)).toEqual(bytes);
          expect(yield* stored(pointer)).toEqual(bytes);
          expect(yield* provider).toEqual({ target, attempts: 1, switches: 1 });
          expect(yield* client.state).toMatchObject({
            _tag: "executing",
            generation: target.generation,
          });
          expect(yield* client.decide(execute)).toMatchObject({
            result: "executing",
            generation: target.generation,
          });
          expect(
            yield* Effect.all([deliver(), deliver()], { concurrency: 2 }),
          ).toEqual([200, 200]);
          expect(yield* provider).toEqual({ target, attempts: 1, switches: 1 });
          expect(yield* client.state).toMatchObject({ _tag: "executing" });
          expect(
            yield* client.decide({ ...observation, actor: start.actor }),
          ).toEqual({ reason: "self" });
          expect(yield* client.decide(observation)).toMatchObject({
            result: "verified",
          });
          yield* runtime.restart;
          expect(yield* deliver()).toBe(409);
          const rebuilt = yield* client.post({ _tag: "Rebuild" });
          expect(rebuilt.status).toBe(200);
          const rows = yield* Effect.promise<unknown>(() => rebuilt.json());
          const results = Schema.Array(
            Schema.Struct({ position: Position, result: Schema.String }),
          );
          expect(yield* Schema.decodeUnknownEffect(results)(rows)).toEqual(
            ["reserved", "approved", "executing", "verified"].map(
              (result, i) => ({ result, position: Position.make(i + 1) }),
            ),
          );
          expect(Schema.is(Position)(0)).toBe(false);
        }),
      ),
    ),
  30000,
);

test(
  "a missing desired pointer cannot be recreated from a switch or a healthy callback",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const scope = Scope.make("example/changed/staging");
          const { client, provider, deliver, target, observation } =
            yield* prepare(runtime, scope);
          expect(yield* deliver()).toBe(200);
          const bucket = yield* runtime.bucket;
          yield* Effect.promise(() => bucket.delete(pointerKey(scope)));
          yield* runtime.restart;
          expect(yield* deliver()).toBe(409);
          expect((yield* client.send(observation)).status).toBe(409);
          expect(
            (yield* client.send({
              ...observation,
              action: { ...observation.action, healthy: false },
            })).status,
          ).toBe(409);
          expect(yield* client.state).toMatchObject({ _tag: "executing" });
          expect(yield* provider).toEqual({ target, attempts: 1, switches: 1 });
          const recovered = yield* runtime.bucket;
          expect(
            yield* Effect.promise(() => recovered.head(pointerKey(scope))),
          ).toBeNull();
        }),
      ),
    ),
  30000,
);

test(
  "the next approved generation replaces only its exact predecessor and fences old dispatch",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const scope = Scope.make("example/next/staging");
          const { client, provider, deliver, target, promotion, observation } =
            yield* prepare(runtime, scope);
          expect(yield* deliver()).toBe(200);
          expect(yield* client.decide(observation)).toMatchObject({
            result: "verified",
          });
          const next = yield* site("next", Generation.make(target.generation));
          const request = {
            ...promotion,
            operation: "second",
            generation: target.generation,
            plan: {
              ...promotion.plan,
              id: next.fact.promotionId,
              release: next.digest,
              evidence: next.evidence,
            },
            action: { ...promotion.action, proof: next.fact },
          };
          expect(yield* client.decide(request)).toMatchObject({
            result: "reserved",
          });
          expect(
            yield* client.decide({
              ...request,
              actor: approve.actor,
              action: approve.action,
            }),
          ).toMatchObject({ result: "approved" });
          expect(
            yield* client.decide({
              ...request,
              actor: start.actor,
              action: start.action,
            }),
          ).toMatchObject({ result: "executing" });
          const replacement = {
            scope,
            operation: request.operation,
            generation: request.generation + 1,
            plan: request.plan,
          };
          const command = { _tag: "Deliver", target: replacement };
          expect(
            (yield* client.post({ ...command, stop: "provider" })).status,
          ).toBe(503);
          yield* runtime.restart;
          expect(yield* deliver()).toBe(409);
          expect(yield* client.decide(observation)).toMatchObject({
            result: "verified",
            generation: target.generation,
          });
          expect(yield* client.state).toMatchObject({
            _tag: "executing",
            generation: replacement.generation,
          });
          expect((yield* client.post(command)).status).toBe(200);
          expect(yield* provider).toEqual({
            target: replacement,
            attempts: 2,
            switches: 2,
          });
          expect(
            yield* client.decide({ ...observe, ...replacement }),
          ).toMatchObject({ result: "verified" });
          expect(yield* client.state).toMatchObject({
            live: next.digest,
            previous: { release: target.plan.release },
          });
        }),
      ),
    ),
  30000,
);

test(
  "unsigned delivery returns a permanent conflict when the provider drifts",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const scope = Scope.make("example/drift/staging");
          const { target, deliver, provider } = yield* prepare(runtime, scope);
          const replacement = { ...target, operation: "foreign" };
          const namespace = yield* runtime.provider;
          const body = yield* Schema.encodeEffect(
            Schema.fromJsonString(Schema.Unknown),
          )({ previous: null, target: replacement });
          const response = yield* Effect.promise(() =>
            namespace
              .get(namespace.idFromName(scope))
              .fetch("https://provider.test/", { method: "POST", body }),
          );
          expect(response.status).toBe(200);
          expect(yield* deliver()).toBe(409);
          expect(yield* provider).toEqual({
            attempts: 1,
            switches: 1,
            target: replacement,
          });
        }),
      ),
    ),
  30_000,
);
