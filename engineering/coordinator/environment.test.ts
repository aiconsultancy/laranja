import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { type Brand, DateTime, Effect, Result, Schema } from "effect";

import {
  Change,
  CommandId,
  Environment,
  Generation,
  ReleaseId,
  Scope,
} from "./environment.ts";
import {
  approve,
  history,
  observe,
  request,
  restore,
  send,
  start,
  trialLayer,
} from "./fixture.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Same<Left, Right> = [Left, Right] extends [Right, Left] ? true : false;
type Assert<Value extends true> = Value;
export type CoordinatorContract = [
  Assert<
    Same<
      Extract<Parameters<Environment["Service"]["get"]>[0], string>,
      typeof Scope.Type
    >
  >,
  Has<"TrialEnvironmentScope", Change["scope"]>,
  Has<"TrialOperationId", Change["operation"]>,
  Has<"PrincipalId", Change["actor"]>,
  Has<"TrialGeneration", Change["generation"]>,
  Has<"TrialPlanId", Change["plan"]["id"]>,
  Has<"TrialReleaseId", Change["plan"]["release"]>,
  Has<"TrialCommandId", typeof CommandId.Type>,
  Has<"EvidenceId", NonNullable<Change["plan"]["evidence"]>>,
  Has<
    "PrincipalId",
    Extract<
      typeof Environment.definition.state.Type,
      { _tag: "executing" }
    >["executor"]
  >,
];

test("replays a failed promotion and independently approved recovery", () => {
  const replay = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = yield* Schema.decodeEffect(Scope)(request.scope);
    for (const step of history) {
      const before = yield* client.get(scope);
      if ("reason" in step) {
        const refusal = yield* Effect.flip(send(step.input));
        expect(refusal).toMatchObject({ _tag: "Denied", reason: step.reason });
        expect(yield* client.get(scope)).toEqual(before);
        continue;
      }
      const receipt = yield* send(step.input);
      const after = yield* client.get(scope);
      expect(receipt.reply.result).toBe(step.result);
      expect(receipt.events).toHaveLength(1);
      expect(after.generation).toBe(
        Generation.make(
          before.generation + (step.result === "executing" ? 1 : 0),
        ),
      );
      expect(after.live).toBe(
        step.result === "verified"
          ? ReleaseId.make(step.input.plan.release)
          : before.live,
      );
      if (after._tag === "approved" || after._tag === "executing") {
        expect(after.requester).not.toBe(after.approver);
      }
    }
    expect(yield* client.get(scope)).toEqual({
      _tag: "idle",
      generation: Generation.make(19),
      live: ReleaseId.make("r41"),
    });
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});

test("allows only one reservation for competing requests in the same environment", () => {
  const race = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = yield* Schema.decodeEffect(Scope)(request.scope);
    const contender = { ...request, operation: "competing" };
    const [first, second] = yield* Effect.all(
      [Effect.result(send(request)), Effect.result(send(contender))],
      { concurrency: 2 },
    );
    expect([first, second].filter(Result.isSuccess)).toHaveLength(1);
    expect(
      [first, second].filter(Result.isFailure).map((reply) => reply.failure),
    ).toMatchObject([{ _tag: "Denied", reason: "busy" }]);
    const winner = Result.isSuccess(first) ? request : contender;
    expect(yield* client.get(scope)).toMatchObject({
      _tag: "reserved",
      generation: Generation.make(17),
      operation: winner.operation,
    });
  });
  return Effect.runPromise(race.pipe(Effect.provide(trialLayer)));
});

test("returns original receipts after settlement and scopes command IDs per environment", () => {
  const replay = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = yield* Schema.decodeEffect(Scope)(request.scope);
    const requestReceipt = yield* send(request);
    yield* send(approve);
    const startReceipt = yield* send(start, "start-receipt");
    expect((yield* send(observe)).reply.result).toBe("verified");
    const verified = {
      _tag: "idle",
      generation: Generation.make(18),
      live: ReleaseId.make("r42"),
    } satisfies typeof Environment.definition.state.Type;
    expect(yield* client.get(scope)).toEqual(verified);
    expect(yield* send(request)).toEqual(requestReceipt);
    expect(yield* send(start, "start-receipt")).toEqual(startReceipt);
    const changed = { ...request, plan: { ...request.plan, id: "plan-b" } };
    expect(yield* Effect.flip(send(changed))).toMatchObject({
      _tag: "CommandIdReused",
    });
    const other = yield* send({ ...request, scope: "example/demo/testing" });
    expect(other.stream).not.toBe(requestReceipt.stream);
    expect(other.reply.result).toBe("reserved");
    expect(other.version).toBe(1);
    expect(yield* client.get(scope)).toEqual(verified);
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});

test("round-trips fixture inputs and rejects invalid or missing scope and domain values", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const decode = Schema.decodeUnknownEffect(Change);
      const change = yield* decode(request);
      expect(yield* Schema.encodeEffect(Change)(change)).toEqual(request);
      const { scope: _scope, ...missingScope } = request;
      const invalid = [
        missingScope,
        { ...request, scope: "production" },
        { ...request, scope: "example/../staging" },
        { ...request, operation: "" },
        { ...request, actor: " " },
        { ...request, generation: -1 },
        { ...request, generation: Number.MAX_SAFE_INTEGER + 1 },
        { ...request, plan: { ...request.plan, release: "" } },
        { ...request, plan: { ...request.plan, evidence: "truncated" } },
        { ...request, plan: { ...request.plan, id: "g".repeat(64) } },
        { ...request, plan: { ...request.plan, id: "" } },
        { ...request, action: { _tag: "Observe", fresh: true } },
      ];
      for (const input of invalid) {
        expect(yield* Effect.flip(decode(input))).toMatchObject({
          _tag: "SchemaError",
        });
      }
      const commandId = yield* Schema.decodeEffect(CommandId)("receipt-id");
      expect(yield* Schema.encodeEffect(CommandId)(commandId)).toBe(
        "receipt-id",
      );
      expect(
        yield* Effect.flip(Schema.decodeEffect(CommandId)("")),
      ).toMatchObject({ _tag: "SchemaError" });
    }),
  ));

test("refuses execution at the largest supported generation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const generation = Number.MAX_SAFE_INTEGER;
      const change = yield* Schema.decodeEffect(Change)({
        ...start,
        generation,
      });
      const state = yield* Schema.decodeEffect(Environment.definition.state)({
        _tag: "approved",
        generation,
        live: "r41",
        scope: change.scope,
        operation: change.operation,
        requester: request.actor,
        approver: approve.actor,
        plan: change.plan,
      });
      expect(
        Environment.predict(state, change, { now: DateTime.makeUnsafe(0) }),
      ).toMatchObject({
        _tag: "Rejected",
        rejection: { _tag: "Denied", reason: "exhausted" },
      });
    }),
  ));

test("release a revoked reservation without letting delayed commands run", () => {
  const replay = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = Scope.make(request.scope);
    const cancel = {
      ...request,
      actor: "user:operator",
      action: { _tag: "Cancel" },
    } satisfies typeof Change.Encoded;
    const accepted = yield* send(request);
    yield* send(approve);
    const revoked = {
      ...start,
      action: { ...start.action, approverGranted: false },
    };
    expect(yield* Effect.flip(send(revoked))).toMatchObject({
      reason: "denied",
    });
    for (const input of [
      { ...cancel, allowed: false },
      { ...cancel, operation: "other" },
      { ...cancel, generation: 16 },
      { ...cancel, plan: restore.plan },
      { ...cancel, scope: "example/other/staging" },
    ]) {
      expect(yield* Effect.flip(send(input))).toMatchObject({ _tag: "Denied" });
    }
    expect((yield* send(cancel)).reply.result).toBe("cancelled");
    expect(
      yield* Effect.flip(send({ ...request, plan: restore.plan })),
    ).toMatchObject({ _tag: "CommandIdReused" });
    expect(yield* send(request)).toEqual(accepted);
    expect(yield* client.get(scope)).toMatchObject({
      _tag: "idle",
      generation: Generation.make(17),
    });
    const replacement = { operation: "replacement" };
    yield* send({ ...request, ...replacement });
    expect(yield* Effect.flip(send(approve))).toMatchObject({
      reason: "stale",
    });
    yield* send({ ...approve, ...replacement });
    expect(yield* Effect.flip(send(start))).toMatchObject({ reason: "stale" });
    yield* send({ ...start, ...replacement });
    expect(
      yield* Effect.flip(send({ ...cancel, ...replacement, generation: 18 })),
    ).toMatchObject({ reason: "phase" });
    expect((yield* client.get(scope))._tag).toBe("executing");
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});

test("bind evidence and require an independent fresh observation", () => {
  const replay = Effect.gen(function* () {
    const scope = Scope.make(request.scope);
    const client = yield* Environment;
    const plan = { ...request.plan, evidence: "1".repeat(64) };
    const changed = { ...plan, evidence: "2".repeat(64) };
    yield* send({ ...request, plan });
    for (const step of [approve, start, observe]) {
      expect(
        yield* Effect.flip(send({ ...step, plan: changed })),
      ).toMatchObject({ reason: "drift" });
      if (step.action._tag !== "Observe") yield* send({ ...step, plan });
    }
    for (const actor of [request.actor, approve.actor, start.actor]) {
      expect(
        yield* Effect.flip(send({ ...observe, plan, actor })),
      ).toMatchObject({ reason: "self" });
    }
    expect(
      yield* Effect.flip(send({ ...observe, plan, allowed: false })),
    ).toMatchObject({ reason: "denied" });
    expect(
      yield* Effect.flip(
        send({ ...observe, plan, scope: "example/other/staging" }),
      ),
    ).toMatchObject({ reason: "phase" });
    expect(yield* Effect.flip(send(observe))).toMatchObject({
      reason: "drift",
    });
    expect((yield* client.get(scope))._tag).toBe("executing");
    expect((yield* send({ ...observe, plan })).reply.result).toBe("verified");
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});

test("a failed recovery preserves the last verified version and needs a new generation", () => {
  const replay = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = Scope.make(request.scope);
    for (const step of [request, approve, start, observe]) yield* send(step);
    for (const step of [request, approve, start])
      yield* send({ ...step, ...restore });
    const attempt = { ...observe, ...restore, generation: 19 };
    const failed = yield* send(
      { ...attempt, action: { ...observe.action, healthy: false } },
      "failed-recovery",
    );
    expect(failed.reply.result).toBe("failed");
    expect(yield* Effect.flip(send(attempt))).toMatchObject({
      reason: "phase",
    });
    expect(yield* client.get(scope)).toMatchObject({
      _tag: "idle",
      generation: Generation.make(19),
      live: ReleaseId.make("r42"),
    });
    const retry = { ...restore, operation: "recovery-20", generation: 19 };
    yield* send({ ...request, ...retry });
    expect(yield* Effect.flip(send({ ...start, ...retry }))).toMatchObject({
      reason: "phase",
    });
    yield* send({ ...approve, ...retry });
    yield* send({ ...start, ...retry });
    expect(yield* Effect.flip(send(attempt))).toMatchObject({
      reason: "stale",
    });
    yield* send({ ...observe, ...retry, generation: 20 });
    expect(yield* client.get(scope)).toMatchObject({
      _tag: "idle",
      generation: Generation.make(20),
      live: ReleaseId.make("r41"),
    });
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});

test("the static rollback receipt survives redelivery without a second execution", () => {
  const replay = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = Scope.make(request.scope);
    for (const [generation, digit] of [
      [17, "1"],
      [18, "2"],
    ] as const) {
      const plan = {
        kind: "static",
        id: digit.repeat(64),
        release: "b".repeat(63) + digit,
        evidence: "a".repeat(63) + digit,
      } as const;
      const operation = "static-" + digit;
      for (const step of [request, approve, start]) {
        yield* send({ ...step, operation, plan, generation });
      }
      yield* send({ ...observe, operation, plan, generation: generation + 1 });
    }
    const before = yield* client.get(scope);
    const target = before.previous;
    ok(target);
    const undo = {
      ...request,
      operation: "undo",
      generation: 19,
      plan: { kind: "static", id: target.evidence, ...target },
      action: { _tag: "Rollback", proofGeneration: 17, artifactVerified: true },
    } satisfies typeof Change.Encoded;
    const first = yield* send(undo);
    expect(first.reply.result).toBe("verified");
    expect(yield* send(undo)).toEqual(first);
    expect(
      yield* Effect.flip(
        send({ ...undo, plan: { ...undo.plan, id: "c".repeat(64) } }),
      ),
    ).toMatchObject({ _tag: "CommandIdReused" });
    expect(yield* client.get(scope)).toEqual({
      _tag: "idle",
      generation: Generation.make(20),
      live: target.release,
      liveEvidence: target.evidence,
    });
  });
  return Effect.runPromise(replay.pipe(Effect.provide(trialLayer)));
});
