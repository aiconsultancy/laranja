import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import root from "../../package.json" with { type: "json" };
import {
  decideRelease,
  Evidence,
  EvidenceId,
  Generation,
  Principal,
  Receipt,
  ReleaseChecks,
  ReleaseError,
  ReleaseCommand,
  State,
} from "../../src/release/index.ts";
import { Environment, Scope } from "./environment.ts";
import {
  approve,
  observe,
  request,
  restore,
  send,
  start,
  trialLayer,
} from "./fixture.ts";
import trial from "./package.json" with { type: "json" };

test("the two installs pin the same Effect version", () => {
  expect(trial.dependencies.effect).toBe(root.devDependencies.effect);
});

// Compare the common decisions. The static pointer has no provider callback,
// approval journal or failed-observation phase. Never substitute one for the other.
test("compare admission and the versions selected after promotion and recovery", () => {
  const run = Effect.gen(function* () {
    const client = yield* Environment;
    const scope = yield* Schema.decodeEffect(Scope)(request.scope);
    const previous = Receipt.fields.artifactDigest.make("1".repeat(64));
    const candidate = Receipt.fields.artifactDigest.make("2".repeat(64));
    const oldProof = EvidenceId.make("a".repeat(64));
    const newProof = EvidenceId.make("b".repeat(64));
    const head = "c".repeat(40);
    const verifier = Principal.make("user:" + approve.actor);
    const actor = Principal.make("user:" + request.actor);
    const state = yield* Schema.decodeEffect(State)({
      generation: request.generation,
      current: previous,
      previous: null,
      currentEvidence: oldProof,
    });
    const admission = yield* Schema.decodeEffect(Evidence)({
      action: "register",
      generation: state.generation,
      candidateHead: head,
      verifier,
      receipt: {
        changeId: "example",
        version: 1,
        proposalDigest: "3".repeat(64),
        head,
        root: ".",
        key: "4".repeat(32),
        artifactDigest: candidate,
        expires: 1000,
      },
    });
    const previousAdmission = Evidence.make({
      ...admission,
      generation: Generation.make(16),
      receipt: Receipt.make({ ...admission.receipt, artifactDigest: previous }),
    });
    const checks = ReleaseChecks.of({
      evidence: (id) => {
        if (id === newProof) return Effect.succeed(admission);
        if (id === oldProof) return Effect.succeed(previousAdmission);
        return Effect.fail(ReleaseError.make({ reason: "evidence-missing" }));
      },
      validateReceipt: () => Effect.void,
      verifyArtifact: (digest) => Effect.succeed(digest === previous),
    });
    const promote = {
      action: "promote",
      key: admission.receipt.key,
      candidateHead: head,
      generation: state.generation,
      evidence: newProof,
    } satisfies typeof ReleaseCommand.Encoded;
    const decide = Effect.fnUntraced(function* (
      current: typeof State.Type,
      input: typeof ReleaseCommand.Encoded,
      principal: typeof Principal.Type = actor,
      eligible: boolean = true,
    ) {
      const command = yield* Schema.decodeEffect(ReleaseCommand)(input);
      return yield* decideRelease(current, command, {
        principal,
        canVerify: (id) => eligible && id === verifier,
      }).pipe(Effect.provideService(ReleaseChecks, checks));
    });

    expect(
      yield* Effect.flip(decide(state, { ...promote, generation: 16 })),
    ).toMatchObject({ reason: "stale-generation" });
    expect(
      yield* Effect.flip(send({ ...request, generation: 16 })),
    ).toMatchObject({ reason: "stale" });
    yield* send(request);
    expect(yield* Effect.flip(decide(state, promote, verifier))).toMatchObject({
      reason: "verifier-not-independent",
    });
    expect(
      yield* Effect.flip(send({ ...approve, actor: request.actor })),
    ).toMatchObject({ reason: "self" });
    yield* send(approve);
    expect(
      yield* Effect.flip(decide(state, promote, actor, false)),
    ).toMatchObject({ reason: "verifier-not-independent" });
    expect(
      yield* Effect.flip(
        send({ ...start, action: { ...start.action, approverGranted: false } }),
      ),
    ).toMatchObject({ reason: "denied" });
    expect(
      yield* Effect.flip(
        decide(state, { ...promote, candidateHead: "d".repeat(40) }),
      ),
    ).toMatchObject({ reason: "evidence-mismatch" });
    expect(
      yield* Effect.flip(
        send({ ...start, plan: { ...start.plan, id: "plan-b" } }),
      ),
    ).toMatchObject({ reason: "drift" });

    const promoted = yield* decide(state, promote);
    yield* send(start);
    yield* send(observe);
    const check = Effect.fnUntraced(function* (
      actual: typeof State.Type,
      expected: 18 | 19,
    ) {
      const recorded = yield* client.get(scope);
      expect(recorded._tag).toBe("idle");
      expect(Number(recorded.generation)).toBe(expected);
      expect(actual.generation).toBe(Generation.make(expected));
      expect([String(recorded.live), actual.current]).toEqual(
        expected === 18 ? ["r42", candidate] : ["r41", previous],
      );
    });
    yield* check(promoted, 18);
    const restored = yield* decide(promoted, {
      action: "rollback",
      generation: promoted.generation,
    });
    yield* send({ ...request, ...restore });
    yield* send({ ...approve, ...restore });
    yield* send({ ...start, ...restore });
    yield* send({ ...observe, ...restore, generation: 19 });
    yield* check(restored, 19);
  });
  return Effect.runPromise(run.pipe(Effect.provide(trialLayer)));
});
