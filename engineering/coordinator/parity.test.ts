import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import root from "../../package.json" with { type: "json" };
import {
  Evidence,
  Generation,
  initialState,
  State,
} from "../../src/release/index.ts";
import { Environment } from "./environment.ts";
import { approve, observe, request, start, type Input } from "./fixture.ts";
import trial from "./package.json" with { type: "json" };
import { accept, refuse, type Model } from "./prediction.ts";
import { history, promoter, shadow, type Site } from "./static-fixture.ts";

test("the two installs pin the same Effect version", () => {
  expect(trial.dependencies.effect).toBe(root.devDependencies.effect);
});

const finishPromotion = Effect.fnUntraced(function* (
  reserved: Model,
  reserve: Input,
) {
  const { operation, generation, plan } = reserve;
  const approved = yield* accept(reserved, {
    ...approve,
    operation,
    generation,
    plan,
  });
  expect(approved).toMatchObject({
    _tag: "approved",
    requester: request.actor,
    approver: approve.actor,
    operation,
    plan,
  });
  const executing = yield* accept(approved, {
    ...start,
    operation,
    generation,
    plan,
  });
  expect(executing).toMatchObject({
    _tag: "executing",
    generation: generation + 1,
    live: reserved.live,
    plan,
  });
  return yield* accept(executing, {
    ...observe,
    operation,
    generation: generation + 1,
    plan,
  });
});

const finishRollback = Effect.fnUntraced(function* (
  state: Model,
  command: Input,
) {
  const started = yield* accept(state, command);
  expect(started).toMatchObject({
    _tag: "recovering",
    executor: command.actor,
    generation: command.generation + 1,
    live: state.live,
    plan: command.plan,
  });
  const observation = {
    ...observe,
    operation: command.operation,
    generation: command.generation + 1,
    plan: command.plan,
  };
  yield* refuse(started, { ...observation, actor: command.actor }, "self");
  yield* refuse(
    started,
    { ...observation, action: { _tag: "Cancel" } },
    "phase",
  );
  return yield* accept(started, observation);
});

const compare = Effect.fnUntraced(function* (
  pointer: typeof State.Type,
  model: Model,
  generation: typeof Generation.Type,
  live: Site,
  previous?: Site,
) {
  expect(pointer).toEqual({
    generation,
    current: live.digest,
    currentEvidence: live.evidence,
    previous: previous?.digest ?? null,
    ...(previous ? { previousEvidence: previous.evidence } : {}),
  });
  expect(model).toEqual(yield* shadow(pointer));
});

test("compare stale generation, independent grants and exact approved promotion inputs", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        state,
        promote,
        reserve,
        decide,
        candidate,
        retained,
        promotionPlan,
      } = yield* history();
      const { plan } = reserve;
      const initial = yield* shadow(state);
      const stale = { ...promote, generation: Generation.make(16) };
      expect(yield* Effect.flip(decide(state, stale))).toMatchObject({
        reason: "stale-generation",
      });
      yield* refuse(
        initial,
        {
          ...reserve,
          generation: stale.generation,
          plan: yield* promotionPlan(stale),
        },
        "stale",
      );

      // Even if all plan fields agree with each other, the archive is authoritative.
      yield* refuse(
        initial,
        { ...reserve, plan: { ...plan, release: retained.digest } },
        "drift",
      );
      yield* refuse(
        initial,
        { ...reserve, plan: { ...plan, evidence: retained.evidence } },
        "drift",
      );
      yield* refuse(
        initial,
        { ...reserve, scope: "example/other/staging" },
        "denied",
      );
      yield* refuse(
        initial,
        { ...reserve, action: request.action },
        "incompatible",
      );
      const reserved = yield* accept(initial, reserve);
      expect(
        yield* Effect.flip(
          decide(state, promote, {
            ...promoter,
            principal: candidate.proof.verifier,
          }),
        ),
      ).toMatchObject({ reason: "verifier-not-independent" });
      yield* refuse(
        reserved,
        { ...approve, plan, actor: request.actor },
        "self",
      );

      yield* refuse(
        reserved,
        { ...approve, plan, scope: "example/other/staging" },
        "stale",
      );
      yield* refuse(
        reserved,
        { ...approve, plan, actor: "user:other" },
        "denied",
      );
      const approved = yield* accept(reserved, { ...approve, plan });
      expect(
        yield* Effect.flip(
          decide(state, promote, { ...promoter, canVerify: () => false }),
        ),
      ).toMatchObject({ reason: "verifier-not-independent" });
      yield* refuse(
        approved,
        {
          ...start,
          plan,
          action: { ...start.action, approverGranted: false },
        },
        "denied",
      );

      const changed = {
        ...promote,
        candidateHead: Evidence.fields.candidateHead.make("d".repeat(40)),
      };
      expect(yield* Effect.flip(decide(state, changed))).toMatchObject({
        reason: "evidence-mismatch",
      });
      yield* refuse(
        initial,
        { ...reserve, plan: yield* promotionPlan(changed) },
        "drift",
      );
      for (const drift of [
        yield* promotionPlan(changed),
        { ...plan, evidence: retained.evidence },
        { ...plan, release: retained.digest },
      ]) {
        yield* refuse(approved, { ...start, plan: drift }, "drift");
      }
    }),
  ));

test("a legacy pointer preserves the serving digest but grants no rollback before or after promotion", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        state,
        serving,
        retained,
        candidate,
        rollback,
        rollbackRequest,
        decide,
        promote,
        reserve,
        recovery,
      } = yield* history("legacy");
      expect(yield* Schema.encodeEffect(State)(state)).toEqual({
        generation: 17,
        current: serving.digest,
        previous: retained.digest,
      });
      const initial = yield* shadow(state);
      expect(
        yield* Schema.encodeEffect(Environment.definition.state)(initial),
      ).toEqual({
        _tag: "idle",
        staticScope: request.scope,
        generation: 17,
        live: serving.digest,
      });
      expect(yield* Effect.flip(decide(state, rollback))).toMatchObject({
        reason: "no-rollback-target",
      });
      yield* refuse(initial, rollbackRequest, "no-target");

      const next = yield* decide(state, promote);
      const observed = yield* finishPromotion(
        yield* accept(initial, reserve),
        reserve,
      );
      yield* compare(next, observed, Generation.make(18), candidate);
      const retry = { ...rollback, generation: next.generation };
      expect(yield* Effect.flip(decide(next, retry))).toMatchObject({
        reason: "no-rollback-target",
      });
      yield* refuse(observed, recovery(retry, serving), "no-target");
    }),
  ));

test("first deployment and in-place verification of legacy bytes create evidence without a recovery target", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const base of ["empty", "unverified"] as const) {
        const { state, candidate, promote, reserve, decide } =
          yield* history(base);
        if (base === "empty") expect(state).toEqual(initialState);
        else expect(state.current).toBe(candidate.digest);
        const next = yield* decide(state, promote);
        const reserved = yield* accept(yield* shadow(state), reserve);
        const observed = yield* finishPromotion(reserved, reserve);
        yield* compare(
          next,
          observed,
          Generation.make(base === "empty" ? 1 : 18),
          candidate,
        );
      }
    }),
  ));

// Both contenders read generation 17. Replay each serial order at the decision
// boundary. The gateway's conditional write and live storage are outside this test.
test("promotion wins, the competing rollback loses and fresh recovery restores exact bytes once", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        state,
        serving,
        candidate,
        rollback,
        rollbackRequest,
        decide,
        promote,
        reserve,
        recovery,
      } = yield* history();
      const reserved = yield* accept(yield* shadow(state), reserve);
      yield* refuse(reserved, rollbackRequest, "busy");
      const next = yield* decide(state, promote);
      const observed = yield* finishPromotion(reserved, reserve);
      yield* compare(next, observed, Generation.make(18), candidate, serving);
      expect(yield* Effect.flip(decide(next, rollback))).toMatchObject({
        reason: "stale-generation",
      });
      yield* refuse(observed, rollbackRequest, "stale");

      const fresh = { ...rollback, generation: next.generation };
      const restored = yield* decide(next, fresh);
      const recovered = yield* finishRollback(
        observed,
        recovery(fresh, serving),
      );
      yield* compare(restored, recovered, Generation.make(19), serving);
      const retry = { ...rollback, generation: restored.generation };
      expect(yield* Effect.flip(decide(restored, retry))).toMatchObject({
        reason: "no-rollback-target",
      });
      yield* refuse(recovered, recovery(retry, serving), "no-target");
    }),
  ));

test("rollback wins and a competing promotion cannot replace the restored digest", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        state,
        retained,
        rollback,
        rollbackRequest,
        decide,
        promote,
        reserve,
      } = yield* history();
      const initial = yield* shadow(state);
      // The gateway authorises the actor before calling decideRelease.
      yield* refuse(initial, { ...rollbackRequest, allowed: false }, "denied");
      yield* refuse(
        initial,
        { ...rollbackRequest, scope: "example/elsewhere/staging" },
        "denied",
      );
      const restored = yield* decide(state, rollback);
      const recovered = yield* finishRollback(initial, rollbackRequest);
      yield* compare(restored, recovered, Generation.make(18), retained);
      expect(yield* Effect.flip(decide(restored, promote))).toMatchObject({
        reason: "stale-generation",
      });
      yield* refuse(recovered, reserve, "stale");
    }),
  ));

test("retained evidence cannot recover missing bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { state, decide, rollback, rollbackRequest } = yield* history(
        "admitted",
        "missing",
      );
      expect(yield* Effect.flip(decide(state, rollback))).toMatchObject({
        reason: "unavailable",
      });
      yield* refuse(yield* shadow(state), rollbackRequest, "incompatible");
    }),
  ));

test("fresh evidence for the already verified digest cannot advance the generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { state, promote, reserve, decide } = yield* history("verified");
      expect(state.currentEvidence).not.toBe(promote.evidence);
      expect(yield* Effect.flip(decide(state, promote))).toMatchObject({
        reason: "already-current",
      });
      yield* refuse(yield* shadow(state), reserve, "already-current");
    }),
  ));

test("rollback rejects evidence for a different digest or from the current generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        state,
        serving,
        candidate,
        retained,
        decide,
        rollback,
        recovery,
      } = yield* history();
      for (const [digest, proof] of [
        [retained.digest, serving],
        [candidate.digest, candidate],
      ] as const) {
        const pointer = State.make({
          ...state,
          previous: digest,
          previousEvidence: proof.evidence,
        });
        expect(yield* Effect.flip(decide(pointer, rollback))).toMatchObject({
          reason: "evidence-mismatch",
        });
        yield* refuse(
          yield* shadow(pointer),
          {
            ...recovery(rollback, proof),
            plan: {
              kind: "static",
              id: proof.evidence,
              evidence: proof.evidence,
              release: digest,
            },
          },
          "drift",
        );
      }
    }),
  ));
