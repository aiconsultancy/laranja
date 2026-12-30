import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";

import {
  EvidenceId,
  Generation,
  initialState,
  Receipt,
  State,
} from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import { Scope } from "./environment.ts";
import {
  currentHandover,
  Epoch,
  handover,
  HandoverInstruction,
  HandoverPermit,
  permits,
  readyToFence,
  transitionReceipts,
} from "./handover.ts";
import { snapshot } from "./snapshot.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type HandoverContract = [
  Has<"TrialWriterEpoch", typeof HandoverPermit.Type.epoch>,
  Has<"TrialWriterEpoch", typeof HandoverInstruction.cases.Activate.Type.epoch>,
  Has<"TrialEnvironmentScope", typeof HandoverPermit.Type.scope>,
];

const scope = Scope.make("example/app/production");
const sibling = Scope.make("example/app/staging");
const digest = Receipt.fields.artifactDigest;
const priorEvidence = EvidenceId.make("3".repeat(64));
const legacy = State.make({
  generation: Generation.make(7),
  current: digest.make("a".repeat(64)),
  previous: digest.make("b".repeat(64)),
  currentEvidence: priorEvidence,
});
const verified = State.make({
  generation: Generation.make(8),
  current: digest.make("c".repeat(64)),
  previous: legacy.current,
  currentEvidence: EvidenceId.make("4".repeat(64)),
  previousEvidence: priorEvidence,
});
const instruction = HandoverInstruction.cases.Import.make({
  scope,
  original: legacy,
  expected: legacy,
});
const pause = HandoverInstruction.cases.Pause.make({
  scope,
  epoch: Epoch.make(1),
});
const activate = HandoverInstruction.cases.Activate.make({
  scope,
  epoch: Epoch.make(2),
});
const restore = HandoverInstruction.cases.Restore.make({
  scope,
  epoch: Epoch.make(3),
});

function store() {
  const values = new Map<string, unknown>();
  return {
    get: (key: string) => values.get(key),
    list: ({ prefix, limit }: { prefix: string; limit: number }) =>
      Array.from(values)
        .filter(([key]) => key.startsWith(prefix))
        .slice(0, limit),
    put: (key: string, value: unknown) =>
      values.set(key, structuredClone(value)),
    delete: (key: string) => values.delete(key),
  };
}

function applied(pointer: typeof State.Type) {
  const { fields } = Target.fields.plan;
  return Target.make({
    scope,
    generation: Target.fields.generation.make(pointer.generation),
    operation: Target.fields.operation.make("promotion"),
    plan: {
      kind: "static",
      id: fields.id.make("d".repeat(64)),
      release: fields.release.make(pointer.current ?? "missing"),
      ...(pointer.currentEvidence ? { evidence: pointer.currentEvidence } : {}),
    },
  });
}

function imported() {
  const kv = store();
  expect(handover(kv, instruction).ok).toBe(true);
  kv.put("applied", applied(legacy));
  return kv;
}

function allowed(
  kv: ReturnType<typeof store>,
  writer: typeof HandoverPermit.Type.writer,
  epoch: number,
) {
  return permits(
    kv,
    HandoverPermit.make({ scope, writer, epoch: Epoch.make(epoch) }),
  );
}

const body = Effect.fnUntraced(function* (response: Response) {
  expect(response.ok).toBe(true);
  const text = yield* Effect.promise(() => response.text());
  return yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
    text,
  );
});

test("import requires the full nonempty legacy pointer and an unused coordinator", () => {
  const kv = store();
  for (const expected of [
    initialState,
    State.make({ ...legacy, generation: Generation.make(8) }),
    State.make({ ...legacy, previous: null }),
    State.make({
      ...legacy,
      previousEvidence: EvidenceId.make("5".repeat(64)),
    }),
  ]) {
    expect(handover(kv, { ...instruction, expected }).status).toBe(409);
    expect(currentHandover(kv)).toBeNull();
  }
  expect(
    handover(kv, {
      ...instruction,
      original: initialState,
      expected: initialState,
    }).status,
  ).toBe(409);
  expect(kv.get("original")).toBeUndefined();

  kv.put("state", snapshot(scope, legacy));
  expect(handover(kv, instruction).status).toBe(409);
  expect(kv.get("state")).toEqual(snapshot(scope, legacy));
});

test("each epoch enables at most one writer and historical receipts never reopen it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const kv = imported();
      expect(allowed(kv, "pilot", 1)).toBe(true);
      expect(allowed(kv, "coordinator", 1)).toBe(false);
      expect(
        permits(
          kv,
          HandoverPermit.make({
            scope: sibling,
            epoch: pause.epoch,
            writer: "pilot",
          }),
        ),
      ).toBe(false);
      expect(handover(kv, { ...pause, scope: sibling }).status).toBe(409);
      expect(handover(kv, { ...activate, epoch: Epoch.make(1) }).status).toBe(
        409,
      );
      const paused = yield* body(handover(kv, pause));
      expect(paused).toEqual({ epoch: 2, writer: "paused", pointer: legacy });
      expect(allowed(kv, "pilot", 1)).toBe(false);
      expect(allowed(kv, "coordinator", 2)).toBe(false);
      expect(yield* body(handover(kv, activate))).toEqual({
        epoch: 3,
        writer: "coordinator",
        pointer: legacy,
      });
      expect(allowed(kv, "coordinator", 3)).toBe(true);
      expect(allowed(kv, "pilot", 3)).toBe(false);

      kv.put("state", snapshot(scope, verified));
      kv.put("applied", applied(verified));
      kv.put("count", 5);
      const restored = yield* body(handover(kv, restore));
      expect(restored).toEqual({
        epoch: 4,
        writer: "pilot",
        pointer: verified,
      });
      expect(yield* body(handover(kv, restore))).toEqual(restored);
      expect(yield* body(handover(kv, pause))).toEqual(paused);
      expect(yield* body(handover(kv, instruction))).toEqual({
        epoch: 1,
        writer: "pilot",
        pointer: legacy,
      });
      expect(handover(kv, { ...restore, epoch: activate.epoch }).status).toBe(
        409,
      );
      expect(allowed(kv, "pilot", 4)).toBe(true);
      expect(allowed(kv, "pilot", 1)).toBe(false);
      expect(allowed(kv, "coordinator", 3)).toBe(false);
      expect(kv.get("original")).toEqual(legacy);
      expect(kv.get("count")).toBe(5);
    }),
  ));

test("an imported pilot cannot name the current release as its own predecessor", () => {
  const impossible = { ...legacy, previous: legacy.current };
  expect(Schema.is(State)(impossible)).toBe(false);
  expect(
    Schema.is(HandoverInstruction)({
      ...instruction,
      original: impossible,
      expected: impossible,
    }),
  ).toBe(false);
});

test("preflight rejects a seed that would reuse the current evidence for a different predecessor", () => {
  const kv = store();
  expect(readyToFence(kv, instruction, applied(legacy), [legacy])).toBe(true);
  const original = State.make({ ...legacy, previousEvidence: priorEvidence });
  expect(
    readyToFence(
      kv,
      { ...instruction, original, expected: original },
      applied(original),
      [original],
    ),
  ).toBe(false);
  expect(currentHandover(kv)).toBeNull();
});

test("historical receipts require a continuous legal history through the current gate", () => {
  const kv = imported();
  expect(handover(kv, pause).ok).toBe(true);
  expect(handover(kv, activate).ok).toBe(true);
  expect(handover(kv, restore).ok).toBe(true);
  expect(transitionReceipts(kv, scope)).toBeDefined();
  const gate = kv.get("handover:fence");
  for (const [phase, epoch] of [
    ["paused", 4],
    ["restored", 5],
    ["active", 3],
    ["imported", 4],
  ]) {
    kv.put("handover:fence", { scope, phase, epoch, pointer: legacy });
    expect(transitionReceipts(kv, scope)).toBeUndefined();
  }
  kv.put("handover:fence", gate);
  const terminal = kv.get("handover:receipt:3");
  const impossible = { scope, phase: "paused", epoch: 4, pointer: legacy };
  kv.put("handover:receipt:3", { instruction: restore, fence: impossible });
  kv.put("handover:fence", impossible);
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  kv.put("handover:fence", gate);
  kv.put("handover:receipt:3", terminal);
  kv.delete("handover:receipt:2");
  expect(transitionReceipts(kv, scope)).toBeUndefined();
});

test("inspection rejects impossible pointer changes and extra receipts after Restore", () => {
  const kv = imported();
  expect(handover(kv, pause).ok).toBe(true);
  expect(handover(kv, activate).ok).toBe(true);
  const inject = (
    step: typeof activate | typeof restore,
    phase: string,
    pointer: typeof legacy,
  ) => {
    const fence = { scope, phase, pointer, epoch: step.epoch + 1 };
    kv.put("handover:receipt:" + step.epoch, { instruction: step, fence });
    kv.put("handover:fence", fence);
  };
  inject(activate, "active", verified);
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  inject(activate, "active", legacy);
  expect(handover(kv, restore).ok).toBe(true);
  inject(restore, "restored", { ...legacy, previous: null });
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  inject(restore, "restored", verified);
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  kv.put("state", snapshot(scope, verified));
  kv.put("applied", applied(verified));
  for (const pointer of [
    { ...verified, previous: legacy.previous },
    { ...verified, previousEvidence: EvidenceId.make("5".repeat(64)) },
  ]) {
    inject(restore, "restored", pointer);
    expect(transitionReceipts(kv, scope)).toBeUndefined();
  }
  inject(restore, "restored", verified);
  expect(transitionReceipts(kv, scope)).toBeDefined();
  kv.put("handover:receipt:4", kv.get("handover:receipt:3"));
  expect(transitionReceipts(kv, scope)).toBeUndefined();
});

test("pause and restore wait for idle state and a reconciled verified switch", () => {
  const kv = imported();
  const idle = snapshot(scope, legacy);
  const target = applied(legacy);
  const reserved = {
    ...idle,
    _tag: "reserved",
    scope,
    operation: target.operation,
    plan: target.plan,
    requester: "user:requester",
  };
  kv.put("state", reserved);
  expect(handover(kv, pause).status).toBe(409);
  expect(allowed(kv, "pilot", 1)).toBe(true);
  kv.put("state", idle);
  expect(handover(kv, pause).ok).toBe(true);
  expect(handover(kv, activate).ok).toBe(true);

  kv.put("state", {
    ...reserved,
    _tag: "executing",
    approver: "user:verifier",
    executor: "service:runner.access",
  });
  expect(handover(kv, restore).status).toBe(409);
  kv.put("state", idle);
  kv.put("pending", applied(verified));
  expect(handover(kv, restore).status).toBe(409);
  kv.delete("pending");
  kv.put("state", { ...idle, generation: verified.generation });
  kv.put("applied", applied(verified));
  expect(handover(kv, restore).status).toBe(409);
  expect(allowed(kv, "coordinator", 3)).toBe(true);
  kv.put("state", snapshot(scope, verified));
  expect(handover(kv, restore).ok).toBe(true);
});

test("inspection allows an active pending switch and a failed observation, but no unrelated pending target", () => {
  const kv = imported();
  expect(handover(kv, pause).ok).toBe(true);
  expect(handover(kv, activate).ok).toBe(true);
  const target = applied(verified);
  const state = { ...snapshot(scope, legacy), generation: target.generation };
  kv.put("state", {
    ...state,
    _tag: "executing",
    scope,
    operation: target.operation,
    plan: target.plan,
    requester: "user:requester",
    approver: "user:approver",
    executor: "service:runner.access",
  });
  kv.put("pending", target);
  expect(transitionReceipts(kv, scope)).toBeDefined();
  kv.put("pending", { ...target, scope: sibling });
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  kv.delete("pending");
  kv.put("applied", target);
  kv.put("state", state);
  expect(transitionReceipts(kv, scope)).toBeUndefined();
  kv.put("state", { ...state, failed: true });
  expect(transitionReceipts(kv, scope)).toBeDefined();
  const recovery = { ...applied(legacy), generation: target.generation + 1 };
  kv.put("state", {
    ...state,
    ...recovery,
    failed: true,
    _tag: "recovering",
    executor: "user:operator",
    verifier: "user:verifier",
  });
  expect(transitionReceipts(kv, scope)).toBeDefined();
  kv.put("pending", recovery);
  expect(transitionReceipts(kv, scope)).toBeDefined();
  kv.delete("pending");
  kv.put("applied", recovery);
  expect(transitionReceipts(kv, scope)).toBeDefined();
});

test("restore before activation preserves the whole imported pointer", () => {
  const kv = imported();
  expect(handover(kv, pause).ok).toBe(true);
  expect(handover(kv, { ...restore, epoch: activate.epoch }).ok).toBe(true);
  expect(handover(kv, activate).status).toBe(409);
  expect(currentHandover(kv)).toEqual({
    scope,
    epoch: restore.epoch,
    writer: "pilot",
    pointer: legacy,
  });
});

test("the scoped permits and instructions validate and round trip", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const roundTrip =
        yield* Schema.encodeEffect(HandoverInstruction)(instruction);
      expect(
        yield* Schema.decodeEffect(HandoverInstruction)(roundTrip),
      ).toEqual(instruction);
      expect(
        Schema.is(HandoverPermit)({ epoch: 0, scope, writer: "pilot" }),
      ).toBe(false);
      expect(
        Schema.is(HandoverPermit)({ epoch: 1, scope, writer: "paused" }),
      ).toBe(false);
      expect(
        Schema.is(HandoverPermit)({
          epoch: 1,
          scope: "production",
          writer: "pilot",
        }),
      ).toBe(false);
      const permit = HandoverPermit.make({
        epoch: pause.epoch,
        scope,
        writer: "pilot",
      });
      expect(
        yield* Schema.decodeEffect(HandoverPermit)(
          yield* Schema.encodeEffect(HandoverPermit)(permit),
        ),
      ).toEqual(permit);
    }),
  ));
