import { expect, test } from "bun:test";
import { ok, strictEqual } from "node:assert";

import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { hash } from "../../src/hosts/import-site.ts";
import {
  runnerControl,
  RunnerCommand,
  UpdateId,
} from "../../src/hosts/runner.ts";
import { Revision } from "../../src/preview-plan/index.ts";
import { Principal } from "../../src/release/index.ts";
import { fixture } from "../../tests/site-fixture.ts";
import { Environment, Generation, ReleaseId } from "./environment.ts";
import { approve, observe, request, start } from "./fixture.ts";
import { accept, refuse } from "./prediction.ts";

const controller = {
  principal: Principal.make("service:controller.access"),
  controller: true,
  operator: false,
};
const operator = {
  principal: Principal.make(request.actor),
  controller: false,
  operator: true,
};

for (const outcome of ["activated", "restored"] as const) {
  test("runner binds the approved offer to the " + outcome + " report", () => {
    const replay = Effect.gen(function* () {
      const store = fixture().env.STORE;
      const offer = yield* Schema.decodeEffect(RunnerCommand)({
        action: "stage",
        id: "1".repeat(32),
        head: "2".repeat(40),
        current: hash("current CLI"),
        candidate: hash("candidate CLI"),
        expires: 600_000,
      });
      strictEqual(offer.action, "stage");
      const staged = yield* runnerControl(store, controller, offer);
      ok(staged);
      const { action: _stage, ...fields } = offer;
      expect(staged).toEqual({ ...fields, phase: "staged" });

      // The runner API binds an offer by ID. The model additionally fingerprints
      // its exact contents, independently of the supervisor's gateway plan.
      const encode = Schema.encodeEffect(Schema.fromJsonString(RunnerCommand));
      const plan = {
        id: hash(yield* encode(offer)),
        release: staged.candidate,
      };
      const binding = {
        scope: "example/runner/staging",
        operation: "runner-" + staged.id,
        plan,
      };
      const initial = yield* Schema.decodeEffect(Environment.definition.state)({
        _tag: "idle",
        generation: request.generation,
        live: staged.current,
      });
      const reserved = yield* accept(initial, {
        ...request,
        ...binding,
        actor: controller.principal,
        allowed: controller.controller,
      });
      const authorize = {
        ...approve,
        ...binding,
        actor: operator.principal,
        allowed: operator.operator,
      };
      const command = {
        action: "request",
        id: staged.id,
      } satisfies typeof RunnerCommand.Type;
      expect(
        (yield* Effect.flip(runnerControl(store, controller, command))).status,
      ).toBe(403);
      yield* refuse(
        reserved,
        {
          ...authorize,
          actor: controller.principal,
          allowed: controller.operator,
        },
        "denied",
      );
      const other = UpdateId.make("3".repeat(32));
      expect(
        (yield* Effect.flip(
          runnerControl(store, operator, { ...command, id: other }),
        )).status,
      ).toBe(409);
      yield* refuse(
        reserved,
        { ...authorize, operation: "runner-" + other },
        "stale",
      );

      const requested = yield* runnerControl(store, operator, command);
      expect(requested).toEqual({
        ...fields,
        phase: "requested",
        requestedBy: operator.principal,
      });
      const approved = yield* accept(reserved, authorize);
      expect(approved).toMatchObject({
        _tag: "approved",
        operation: "runner-" + offer.id,
        plan,
        approver: operator.principal,
      });

      const changed = {
        ...offer,
        head: Revision.make("4".repeat(40)),
      };
      expect(
        (yield* Effect.flip(runnerControl(store, controller, changed))).status,
      ).toBe(409);
      const execute = {
        ...start,
        ...binding,
        actor: controller.principal,
      };
      yield* refuse(
        approved,
        { ...execute, plan: { ...plan, id: hash(yield* encode(changed)) } },
        "drift",
      );
      const executing = yield* accept(approved, execute);

      const report = yield* runnerControl(store, controller, {
        action: outcome,
        id: staged.id,
      });
      ok(report);
      expect(report).toEqual({
        ...fields,
        phase: outcome,
        requestedBy: operator.principal,
      });
      // Only the model has an independent observer. Replay the host report as
      // a synthetic observation, without starting a supervisor or a binary.
      const settled = yield* accept(executing, {
        ...observe,
        ...binding,
        action: { ...observe.action, healthy: report.phase === "activated" },
      });
      expect(settled).toEqual({
        _tag: "idle",
        generation: Generation.make(request.generation + 1),
        live: ReleaseId.make(
          outcome === "activated" ? offer.candidate : offer.current,
        ),
      });
    });
    return Effect.runPromise(replay.pipe(Effect.provide(TestClock.layer())));
  });
}
