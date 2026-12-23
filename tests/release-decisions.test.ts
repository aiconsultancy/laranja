import { expect, test } from "bun:test";

import {
  type Brand,
  Cause,
  Deferred,
  Effect,
  Exit,
  Fiber,
  Layer,
  Schema,
} from "effect";

import {
  Evidence,
  EvidenceId,
  Generation,
  Key,
  Principal,
  Receipt,
  ReleaseChecks,
  ReleaseCommand,
  State,
  decideRelease,
  initialState,
  promotionOffer,
} from "../src/release/index.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Promote = Extract<typeof ReleaseCommand.Type, { action: "promote" }>;
export type ReleaseContract = [
  Has<"ReleaseGeneration", Promote["generation"]>,
  Has<"PreviewKey", Promote["key"]>,
  Has<"Revision", Promote["candidateHead"]>,
  Has<"EvidenceId", Promote["evidence"]>,
  Has<"PrincipalId", (typeof Evidence.Type)["verifier"]>,
  Has<"ArtifactDigest", (typeof Receipt.Type)["artifactDigest"]>,
  Has<"EvidenceId", Parameters<typeof ReleaseChecks.Service.evidence>[0]>,
  Has<
    "ArtifactDigest",
    Parameters<typeof ReleaseChecks.Service.verifyArtifact>[0]
  >,
];

const receipt = Schema.decodeSync(Receipt)({
  changeId: "example",
  version: 1,
  proposalDigest: "a".repeat(64),
  head: "b".repeat(40),
  root: ".",
  key: "c".repeat(32),
  artifactDigest: "d".repeat(64),
  expires: 1,
});
const proof = Evidence.make({
  action: "register",
  receipt,
  candidateHead: Evidence.fields.candidateHead.make("e".repeat(40)),
  generation: Generation.make(0),
  verifier: Principal.make("user:reviewer"),
});
const promotion: Promote = {
  action: "promote",
  key: receipt.key,
  candidateHead: proof.candidateHead,
  generation: proof.generation,
  evidence: EvidenceId.make("f".repeat(64)),
};
const actor = {
  principal: Principal.make("user:operator"),
  canVerify: (id: typeof Principal.Type) => id === proof.verifier,
};

test("release documents round-trip with the existing wire fields", () => {
  const command = Schema.encodeSync(ReleaseCommand)(promotion);
  expect(Schema.decodeSync(ReleaseCommand)(command)).toEqual(promotion);
  for (const patch of [
    { generation: -1 },
    { key: "a".repeat(64) },
    { evidence: "a".repeat(32) },
    { candidateHead: "unknown" },
  ]) {
    expect(() =>
      Schema.decodeSync(ReleaseCommand)({ ...command, ...patch }),
    ).toThrow();
  }
  const evidence = Schema.encodeSync(Evidence)(proof);
  expect(Schema.decodeSync(Evidence)(evidence)).toEqual(proof);
  expect(() =>
    Schema.decodeSync(Evidence)({ ...evidence, verifier: "reviewer" }),
  ).toThrow();
  const legacy = {
    generation: 1,
    current: receipt.artifactDigest,
    previous: null,
  };
  expect(Schema.encodeSync(State)(Schema.decodeSync(State)(legacy))).toEqual(
    legacy,
  );
  expect(() =>
    Schema.decodeSync(State)({ ...legacy, previous: legacy.current }),
  ).toThrow();
});

test("stale generations, revoked or self-verifiers and mismatched evidence cannot reach receipt checks", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const stale = yield* Effect.flip(
        decideRelease(
          initialState,
          { ...promotion, generation: Generation.make(1) },
          actor,
        ),
      ).pipe(Effect.provide(Layer.mock(ReleaseChecks, {})));
      expect(stale.reason).toBe("stale-generation");

      for (const verifier of [
        { ...actor, principal: proof.verifier },
        { ...actor, canVerify: () => false },
      ]) {
        const denied = yield* Effect.flip(
          decideRelease(initialState, promotion, verifier),
        );
        expect(denied.reason).toBe("verifier-not-independent");
        expect(
          promotionOffer(
            initialState,
            receipt,
            promotion.evidence,
            proof,
            verifier,
          ),
        ).toBeUndefined();
      }

      for (const mismatch of [
        { key: Key.make("1".repeat(32)) },
        { candidateHead: receipt.head },
      ]) {
        const denied = yield* Effect.flip(
          decideRelease(initialState, { ...promotion, ...mismatch }, actor),
        );
        expect(denied.reason).toBe("evidence-mismatch");
      }
      const staleProof = yield* Effect.flip(
        decideRelease(initialState, promotion, actor),
      ).pipe(
        Effect.provide(
          Layer.mock(ReleaseChecks, {
            evidence: () =>
              Effect.succeed({ ...proof, generation: Generation.make(1) }),
          }),
        ),
      );
      expect(staleProof.reason).toBe("evidence-mismatch");
    }).pipe(
      Effect.provide(
        Layer.mock(ReleaseChecks, {
          evidence: () => Effect.succeed(proof),
        }),
      ),
    ),
  ));

test("promotion verifies the exact receipt and does not inherit legacy artefacts for rollback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const legacy = State.make({
        generation: Generation.make(1),
        current: receipt.artifactDigest,
        previous: null,
      });
      const verified = { ...proof, generation: legacy.generation };
      const offered = promotionOffer(
        legacy,
        receipt,
        promotion.evidence,
        verified,
        actor,
      );
      expect(offered).toEqual({ ...promotion, generation: legacy.generation });
      expect(
        promotionOffer(
          legacy,
          { ...receipt, head: proof.candidateHead },
          promotion.evidence,
          verified,
          actor,
        ),
      ).toBeUndefined();
      const next = yield* decideRelease(
        legacy,
        { ...promotion, generation: legacy.generation },
        actor,
      );
      expect(yield* Schema.encodeEffect(State)(next)).toEqual({
        generation: 2,
        current: receipt.artifactDigest,
        currentEvidence: promotion.evidence,
        previous: null,
      });
      const denied = yield* Effect.flip(
        decideRelease(
          next,
          { action: "rollback", generation: next.generation },
          actor,
        ),
      );
      expect(denied.reason).toBe("no-rollback-target");
    }).pipe(
      Effect.provide(
        Layer.mock(ReleaseChecks, {
          evidence: (id) =>
            Effect.sync(() => {
              expect(id).toBe(promotion.evidence);
              return { ...proof, generation: Generation.make(1) };
            }),
          validateReceipt: (checked) =>
            Effect.sync(() => {
              expect(checked).toEqual(receipt);
            }),
        }),
      ),
    ),
  ));

test("rollback checks only the admitted previous evidence and its artefact", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const state = State.make({
        generation: Generation.make(2),
        current: Receipt.fields.artifactDigest.make("2".repeat(64)),
        currentEvidence: EvidenceId.make("3".repeat(64)),
        previous: receipt.artifactDigest,
        previousEvidence: promotion.evidence,
      });
      const rollback = {
        action: "rollback",
        generation: state.generation,
      } as const;
      const next = yield* decideRelease(state, rollback, actor);
      expect(yield* Schema.encodeEffect(State)(next)).toEqual({
        generation: 3,
        current: receipt.artifactDigest,
        currentEvidence: promotion.evidence,
        previous: null,
      });
      const mismatch = yield* Effect.flip(
        decideRelease(state, rollback, actor),
      ).pipe(
        Effect.provide(
          Layer.mock(ReleaseChecks, {
            evidence: () =>
              Effect.succeed({ ...proof, generation: state.generation }),
          }),
        ),
      );
      expect(mismatch.reason).toBe("evidence-mismatch");
    }).pipe(
      Effect.provide(
        Layer.mock(ReleaseChecks, {
          evidence: (id) =>
            Effect.sync(() => {
              expect(id).toBe(promotion.evidence);
              return proof;
            }),
          verifyArtifact: (digest) =>
            Effect.sync(() => {
              expect(digest).toBe(receipt.artifactDigest);
              return true;
            }),
        }),
      ),
    ),
  ));

test("cancelling an evidence read interrupts the decision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const reading = yield* Deferred.make<void>();
      const checks = Layer.mock(ReleaseChecks, {
        evidence: () =>
          Deferred.succeed(reading, undefined).pipe(
            Effect.andThen(Effect.never),
          ),
      });
      const pending = yield* decideRelease(initialState, promotion, actor).pipe(
        Effect.provide(checks),
        Effect.forkChild,
      );
      yield* Deferred.await(reading);
      yield* Fiber.interrupt(pending);
      const exit = yield* Fiber.await(pending);
      expect(Exit.isFailure(exit) && Cause.hasInterruptsOnly(exit.cause)).toBe(
        true,
      );
    }),
  ));
