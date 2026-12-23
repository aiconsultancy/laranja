import { VaultTest } from "@alchemy.run/domain";
import * as InMemory from "@alchemy.run/domain/InMemory";
import { Effect, Layer, Schema } from "effect";

import { Change, CommandId, Environment, Releases } from "./environment.ts";

export type Input = typeof Change.Encoded;

export const request = {
  _tag: "Change",
  scope: "example/demo/staging",
  operation: "promotion-18",
  actor: "user:owner",
  generation: 17,
  plan: { id: "plan-a", release: "r42" },
  allowed: true,
  action: { _tag: "Request", compatible: true },
} satisfies Input;
export const approve = {
  ...request,
  actor: "user:check",
  action: { _tag: "Approve", fresh: true },
} satisfies Input;
export const start = {
  ...request,
  actor: "service:runner.access",
  action: {
    _tag: "Start",
    fresh: true,
    compatible: true,
    requesterGranted: true,
    approverGranted: true,
  },
} satisfies Input;
export const observe = {
  ...request,
  actor: "service:observer.access",
  generation: 18,
  action: { _tag: "Observe", fresh: true, healthy: true },
} satisfies Input;
export const restore = {
  operation: "promotion-19",
  plan: { id: "plan-restore", release: "r41" },
  generation: 18,
};

export const trialLayer = Layer.unwrap(
  Effect.sync(() =>
    Releases.layer(Layer.empty).pipe(
      Layer.provide(
        Layer.merge(InMemory.make({ now: () => 0 }).layer, VaultTest),
      ),
    ),
  ),
);

export const send = Effect.fnUntraced(function* (
  input: Input,
  commandId?: typeof CommandId.Encoded,
) {
  const client = yield* Environment;
  const change = yield* Schema.decodeEffect(Change)(input);
  // Reserve the operation ID once per scope, even after cancellation. A
  // transport retry cannot re-open the old operation under a fresh request ID.
  if (change.action._tag === "Request" || change.action._tag === "Rollback")
    return yield* client.send(change, {
      commandId: "operation:" + change.operation,
    });
  if (commandId === undefined) return yield* client.send(change);
  const id = yield* Schema.decodeEffect(CommandId)(commandId);
  return yield* client.send(change, { commandId: id });
});

type Step =
  | {
      input: Input;
      result: "reserved" | "approved" | "executing" | "failed" | "verified";
    }
  | { input: Input; reason: (typeof Change.rejects)[0]["Type"]["reason"] };

export const history: readonly Step[] = [
  { input: { ...request, allowed: false }, reason: "denied" },
  { input: { ...request, generation: 16 }, reason: "stale" },
  { input: request, result: "reserved" },
  { input: { ...request, operation: "other" }, reason: "busy" },
  { input: start, reason: "phase" },
  { input: { ...approve, actor: request.actor }, reason: "self" },
  { input: { ...approve, allowed: false }, reason: "denied" },
  { input: approve, result: "approved" },
  { input: approve, reason: "phase" },
  {
    input: { ...start, action: { ...start.action, requesterGranted: false } },
    reason: "denied",
  },
  {
    input: { ...start, action: { ...start.action, approverGranted: false } },
    reason: "denied",
  },
  {
    input: { ...start, action: { ...start.action, fresh: false } },
    reason: "stale",
  },
  {
    input: { ...start, plan: { ...start.plan, id: "plan-b" } },
    reason: "drift",
  },
  {
    input: { ...start, plan: { ...start.plan, release: "r43" } },
    reason: "drift",
  },
  {
    input: { ...start, action: { ...start.action, compatible: false } },
    reason: "incompatible",
  },
  { input: start, result: "executing" },
  { input: start, reason: "phase" },
  {
    input: { ...request, generation: 18, operation: "competing" },
    reason: "busy",
  },
  { input: { ...observe, generation: 17 }, reason: "stale" },
  {
    input: { ...observe, action: { ...observe.action, fresh: false } },
    reason: "stale",
  },
  {
    input: { ...observe, plan: { ...observe.plan, id: "plan-b" } },
    reason: "drift",
  },
  {
    input: { ...observe, action: { ...observe.action, healthy: false } },
    result: "failed",
  },
  { input: { ...request, ...restore }, result: "reserved" },
  { input: { ...start, ...restore }, reason: "phase" },
  { input: { ...approve, ...restore }, result: "approved" },
  { input: { ...start, ...restore }, result: "executing" },
  { input: { ...observe, generation: 19 }, reason: "stale" },
  { input: { ...observe, ...restore, generation: 19 }, result: "verified" },
  { input: { ...observe, ...restore, generation: 19 }, reason: "phase" },
];
