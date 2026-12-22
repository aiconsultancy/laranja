import { test, expect } from "bun:test";

import { Effect, Schema, type Brand } from "effect";

import {
  Deployment,
  approval,
  Update,
  checkSwitch,
  observedSwitch,
  selfUpdate,
  Version,
} from "../src/hosts/self-update.ts";
type Has<B extends string, T extends Brand.Brand<B>> = T;
export type IdChecks = [
  Has<"GatewayVersion", typeof Version.Type>,
  Has<"GatewayApproval", typeof approval.Type>,
  Has<"GatewayDeployment", typeof Deployment.Type.id>,
  Has<"GatewayId", typeof Update.Type.worker>,
  Has<"GatewayName", typeof Update.Type.name>,
];
const id = "22222222-2222-4222-8222-222222222222";
const before = "33333333-3333-4333-8333-333333333333";
const after = "44444444-4444-4444-8444-444444444444";
const previous = { id, versions: [{ version_id: before, percentage: 100 }] };
test("a split or malformed deployment cannot become a recovery point", () => {
  expect(Schema.is(Deployment)(previous)).toBe(true);
  expect(
    Schema.is(Deployment)({
      ...previous,
      versions: [...previous.versions, ...previous.versions],
    }),
  ).toBe(false);
  expect(Schema.is(Deployment)({ ...previous, id: "../other" })).toBe(false);
});
test("promotion and recovery each require the expected deployment and exact version", () => {
  const old = Schema.decodeUnknownSync(Deployment)(previous);
  const next = Schema.decodeSync(Version)(after);
  const active = Schema.decodeSync(Deployment)({
    id: after,
    versions: [{ version_id: after, percentage: 100 }],
  });
  expect(checkSwitch(old, old, next, undefined)).toBe(true);
  expect(checkSwitch(active, old, next, undefined)).toBe(false);
  expect(checkSwitch({ ...old, id: active.id }, old, next, undefined)).toBe(
    false,
  );
  expect(checkSwitch(active, old, next, active.id)).toBe(true);
  expect(checkSwitch(active, old, next, old.id)).toBe(false);
  expect(checkSwitch({ ...old, id: active.id }, old, next, active.id)).toBe(
    false,
  );
});

test("a lost response needs matching deployment history and approval", () => {
  const parent = Schema.decodeUnknownSync(Deployment)(previous);
  const dest = Version.make(after);
  const active = Schema.decodeSync(Deployment)({
    id: after,
    versions: [{ version_id: after, percentage: 100 }],
  });
  const history = { active, parent, message: "Laranja promote pin" };
  expect(observedSwitch(history, parent, dest, history.message)).toBe(true);
  expect(
    observedSwitch(
      { ...history, parent: undefined },
      parent,
      dest,
      history.message,
    ),
  ).toBe(false);
  expect(
    observedSwitch(
      { ...history, parent: active },
      parent,
      dest,
      history.message,
    ),
  ).toBe(false);
  expect(observedSwitch(history, parent, dest, "another approval")).toBe(false);
  expect(
    observedSwitch(history, parent, Version.make(before), history.message),
  ).toBe(false);
});
test("bad arguments are distinct from rejected plans and unknown traffic state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* Effect.flip(selfUpdate(["stage-self"]))).phase).toBe(
        "arguments",
      );
    }),
  ));
