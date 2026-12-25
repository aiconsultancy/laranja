import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import { sha } from "../src/hosts/build.ts";
import {
  readRunnerStatus,
  runnerControl,
  RunnerCommand,
  runnerRoute,
  type UpdateId,
} from "../src/hosts/runner.ts";
import { Principal } from "../src/release/index.ts";
import { fixture } from "./site-fixture.ts";

const operator = {
  principal: Principal.make("user:operator"),
  operator: true,
  controller: false,
};
const controller = {
  principal: Principal.make("service:controller.access"),
  operator: false,
  controller: true,
};
const offer = Schema.decodeSync(RunnerCommand.members[0])({
  action: "stage",
  id: "a".repeat(32),
  head: "b".repeat(40),
  current: sha("old CLI"),
  candidate: sha("new CLI"),
  expires: 60_000,
});
const command = { action: "request", id: offer.id } as const;
function request(form: boolean) {
  const origin = "https://example.com";
  const body = form ? "id=" + offer.id : JSON.stringify(command);
  return new Request(origin + "/p/runner", {
    method: "POST",
    body,
    headers: {
      origin,
      "sec-fetch-site": "same-origin",
      "X-Laranja-Command": "1",
      "content-type": form
        ? "application/x-www-form-urlencoded"
        : "application/json",
      "content-length": String(body.length),
    },
  });
}

test("refuse a runner request through JSON, form and direct calls without changing the offer or blocking restoration", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { STORE } = fixture().env;
      const rejected = new Response(null, { status: 409 });
      const deny = (id: typeof UpdateId.Type) => {
        expect(id).toBe(offer.id);
        return Effect.fail(rejected);
      };
      expect(yield* readRunnerStatus(STORE)).toBeNull();
      const staged = yield* runnerControl(STORE, controller, offer, deny);
      for (const form of [false, true]) {
        expect(
          yield* Effect.flip(runnerRoute(request(form), STORE, operator, deny)),
        ).toBe(rejected);
        expect(yield* readRunnerStatus(STORE)).toEqual(staged);
      }
      expect(
        yield* Effect.flip(runnerControl(STORE, operator, command, deny)),
      ).toBe(rejected);
      expect(yield* readRunnerStatus(STORE)).toEqual(staged);
      const requested = yield* runnerControl(
        STORE,
        operator,
        command,
        () => Effect.void,
      );
      expect(requested?.phase).toBe("requested");
      const result = yield* runnerControl(
        STORE,
        controller,
        { action: "restored", id: offer.id },
        deny,
      );
      expect(result?.phase).toBe("restored");
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an offer expiring during preflight remains unrequested", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { STORE } = fixture().env;
      const staged = yield* runnerControl(STORE, controller, offer);
      const error = yield* Effect.flip(
        runnerControl(STORE, operator, command, () =>
          TestClock.adjust("1 minute"),
        ),
      );
      expect(error.status).toBe(409);
      expect(yield* readRunnerStatus(STORE)).toEqual(staged);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("preflight cannot overwrite a concurrent operator's request", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { STORE } = fixture().env;
      yield* runnerControl(STORE, controller, offer);
      const second = { ...operator, principal: Principal.make("user:second") };
      const lost = yield* Effect.flip(
        runnerControl(STORE, operator, command, () =>
          runnerControl(STORE, second, command, () => Effect.void).pipe(
            Effect.asVoid,
          ),
        ),
      );
      expect(lost.status).toBe(409);
      expect(yield* readRunnerStatus(STORE)).toMatchObject({
        phase: "requested",
        requestedBy: second.principal,
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));
