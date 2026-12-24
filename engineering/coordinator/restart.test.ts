import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Generation, type State } from "../../src/release/index.ts";
import { Change, Environment, Scope } from "./environment.ts";
import { approve, observe, start, type Input } from "./fixture.ts";
import { accept } from "./prediction.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import { history, shadow } from "./static-fixture.ts";

function coordinator(runtime: CoordinatorRuntime, scope: typeof Scope.Type) {
  const url = "https://coordinator.test/";
  const post = Effect.fnUntraced(function* (
    body:
      | {
          _tag: "Seed";
          scope: typeof Scope.Type;
          pointer: typeof State.Encoded;
        }
      | { _tag: "Decide"; input: Input },
  ) {
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(body);
    return yield* runtime.request(
      scope,
      new Request(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: encoded,
      }),
    );
  });
  const send = (input: Input) => post({ _tag: "Decide", input });
  return {
    seed: Effect.fnUntraced(function* (pointer: typeof State.Encoded) {
      expect((yield* post({ _tag: "Seed", scope, pointer })).status).toBe(201);
    }),
    send,
    decide: Effect.fnUntraced(function* (input: Input) {
      const response = yield* send(input);
      expect(response.status).toBe(200);
      return yield* Effect.promise<unknown>(() => response.json());
    }),
    state: Effect.gen(function* () {
      const response = yield* runtime.request(scope, new Request(url));
      expect(response.status).toBe(200);
      const body = yield* Effect.promise<unknown>(() => response.json());
      return yield* Schema.decodeUnknownEffect(Environment.definition.state)(
        body,
        { onExcessProperty: "error" },
      );
    }),
  };
}

function receipt(
  input: Input,
  result: typeof Change.reply.Type.result,
  generation = input.generation,
) {
  return { result, generation, operation: input.operation };
}

test(
  "restart preserves a race winner and a cancelled receipt in independent environments",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const { state, reserve, rollbackRequest, decide, promote } =
            yield* history("legacy");
          const initial = yield* shadow(state);
          const scope = Scope.make(reserve.scope);
          const otherScope = Scope.make("example/second/staging");
          const staging = coordinator(runtime, scope);
          const testing = coordinator(runtime, otherScope);
          yield* Effect.all([staging.seed(state), testing.seed(state)], {
            concurrency: 2,
          });
          expect(yield* staging.decide(rollbackRequest)).toEqual({
            reason: "no-target",
          });

          const contender = { ...reserve, operation: "competing-promotion" };
          const [first, second] = yield* Effect.all(
            [staging.decide(reserve), staging.decide(contender)],
            { concurrency: 2 },
          );
          const reserved = Schema.is(Change.reply)(first) ? reserve : contender;
          const accepted = receipt(reserved, "reserved");
          expect([first, second]).toEqual(
            reserved === reserve
              ? [accepted, { reason: "busy" }]
              : [{ reason: "busy" }, accepted],
          );
          const otherReservation = { ...reserved, scope: otherScope };
          expect(
            yield* Effect.all(
              [staging.decide(reserved), testing.decide(otherReservation)],
              { concurrency: 2 },
            ),
          ).toEqual([accepted, accepted]);
          const cancel = {
            ...otherReservation,
            actor: "user:operator",
            action: { _tag: "Cancel" },
          } satisfies Input;
          expect(yield* testing.decide(cancel)).toEqual(
            receipt(cancel, "cancelled"),
          );

          yield* runtime.restart;

          expect(yield* staging.state).toEqual(
            yield* accept(initial, reserved),
          );
          const otherInitial = { ...initial, staticScope: otherScope };
          expect(yield* testing.state).toEqual(otherInitial);
          expect(yield* testing.decide(cancel)).toEqual(
            receipt(cancel, "cancelled"),
          );
          expect(yield* testing.decide(otherReservation)).toEqual(accepted);
          expect(
            (yield* testing.send({
              ...otherReservation,
              action: { ...otherReservation.action, compatible: false },
            })).status,
          ).toBe(409);
          expect(yield* testing.state).toEqual(otherInitial);

          const approval = {
            ...reserved,
            actor: approve.actor,
            action: approve.action,
          };
          const execute = {
            ...reserved,
            actor: start.actor,
            action: start.action,
          };
          expect(yield* staging.decide(approval)).toEqual(
            receipt(approval, "approved"),
          );
          expect(
            yield* staging.decide({
              ...execute,
              action: { ...execute.action, approverGranted: false },
            }),
          ).toEqual({ reason: "denied" });
          expect(yield* staging.decide(execute)).toEqual(
            receipt(execute, "executing", execute.generation + 1),
          );
          const verified = {
            ...reserved,
            actor: observe.actor,
            action: observe.action,
            generation: reserved.generation + 1,
          };
          expect(yield* staging.decide(verified)).toEqual(
            receipt(verified, "verified"),
          );
          expect(yield* staging.state).toEqual(
            yield* shadow(yield* decide(state, promote)),
          );
          expect(yield* testing.state).toEqual(otherInitial);
        }),
      ),
    ),
  30_000,
);

test(
  "failed observation and rollback retain their exact effects and receipts after restart",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const {
            state,
            reserve,
            rollback,
            rollbackRequest,
            retained,
            recovery,
            decide,
          } = yield* history();
          const failed = coordinator(runtime, Scope.make(reserve.scope));
          const recoveryScope = Scope.make("example/demo/recovery");
          const recovered = coordinator(runtime, recoveryScope);
          yield* Effect.all([failed.seed(state), recovered.seed(state)], {
            concurrency: 2,
          });

          expect(yield* failed.decide(reserve)).toEqual(
            receipt(reserve, "reserved"),
          );
          const approval = {
            ...reserve,
            actor: approve.actor,
            action: approve.action,
          };
          expect(yield* failed.decide(approval)).toEqual(
            receipt(approval, "approved"),
          );
          const execute = {
            ...reserve,
            actor: start.actor,
            action: start.action,
          };
          const generation = Generation.make(reserve.generation + 1);
          const execution = receipt(execute, "executing", generation);
          expect(
            yield* Effect.all(
              [failed.decide(execute), failed.decide(execute)],
              {
                concurrency: 2,
              },
            ),
          ).toEqual([execution, execution]);

          const observation = {
            ...reserve,
            actor: observe.actor,
            generation,
            action: { ...observe.action, healthy: false },
          };
          yield* runtime.restart;

          const executing = yield* failed.state;
          expect(executing).toMatchObject({
            ...(yield* shadow(state)),
            _tag: "executing",
            generation,
            operation: reserve.operation,
            plan: reserve.plan,
          });
          expect(
            yield* failed.decide({
              ...observation,
              action: observe.action,
              generation: reserve.generation,
            }),
          ).toEqual({ reason: "stale" });
          expect(yield* failed.state).toEqual(executing);
          expect(yield* failed.decide(observation)).toEqual(
            receipt(observation, "failed"),
          );
          const undo = { ...rollbackRequest, scope: recoveryScope };
          const rollbackReceipt = receipt(undo, "verified", generation);
          expect(yield* recovered.decide(undo)).toEqual(rollbackReceipt);

          yield* runtime.restart;

          const failedPointer = { ...state, generation };
          const failedState = yield* shadow(failedPointer);
          const restoredState = yield* shadow(yield* decide(state, rollback));
          expect(yield* failed.state).toEqual(failedState);
          expect(yield* recovered.state).toEqual({
            ...restoredState,
            staticScope: recoveryScope,
          });
          expect(yield* failed.decide(execute)).toEqual(execution);
          expect(yield* failed.decide(observation)).toEqual(
            receipt(observation, "failed"),
          );
          expect(
            (yield* failed.send({
              ...observation,
              action: observe.action,
            })).status,
          ).toBe(409);
          expect(yield* recovered.decide(undo)).toEqual(rollbackReceipt);
          expect(
            (yield* recovered.send({
              ...reserve,
              scope: recoveryScope,
              operation: undo.operation,
            })).status,
          ).toBe(409);
          expect(
            yield* recovered.decide({
              ...recovery({ ...rollback, generation }, retained),
              scope: recoveryScope,
            }),
          ).toEqual({ reason: "no-target" });
          expect(yield* failed.state).toEqual(failedState);
          expect(yield* recovered.state).toEqual({
            ...restoredState,
            staticScope: recoveryScope,
          });
        }),
      ),
    ),
  30_000,
);
