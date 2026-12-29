import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { pointerKey } from "./desired.ts";
import { DirectExecution } from "./direct-execution.ts";
import { scope } from "./direct-folder-fixture.ts";
import { fixture, json, rehearsal } from "./direct-test-fixture.ts";
import { Environment } from "./environment.ts";
import { originKey } from "./static-origin.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(DirectExecution));
const report = Schema.encodeEffect(Schema.fromJsonString(Report));
const path = "/_direct-observe";
const execution = "/_direct-run";
const status = Schema.fromJsonString(
  Schema.Struct({
    count: Schema.Natural,
    state: Environment.definition.state,
    applied: Schema.NullOr(Target),
    appliedAt: Schema.optionalKey(Schema.Natural),
    pending: Schema.optionalKey(Target),
  }),
);

test.each([
  "failure",
  "pending",
  "hold",
  "desired",
  "origin",
  "late",
  "expired",
  "lost",
] as const)(
  "direct observation after %s",
  (scenario) =>
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const {
          registration,
          owner,
          reviewer,
          send,
          reserve,
          approve,
          target,
        } = yield* fixture(runtime, keys);
        const runner = yield* keys.token("service:runner.access");
        const observer = registration.rules.observer;
        const token = yield* keys.token(observer);
        const command = Effect.fnUntraced(function* (
          action: string,
          body?: string,
        ) {
          const response = yield* runtime.request(
            scope,
            new Request("https://fixture.invalid/" + action, {
              method: "POST",
              ...(body ? { body } : {}),
            }),
          );
          expect(response.status).toBe(200);
        });
        const inspect = Effect.gen(function* () {
          const response = yield* runtime.request(
            scope,
            new Request("https://fixture.invalid/inspect"),
          );
          return yield* Schema.decodeEffect(status)(
            yield* Effect.promise(() => response.text()),
          );
        });
        expect((yield* send(owner, reserve)).status).toBe(200);
        expect((yield* send(reviewer, approve)).status).toBe(200);
        expect(
          (yield* send(
            runner,
            yield* encode({ action: "Start", target }),
            execution,
          )).status,
        ).toBe(200);
        const first = Target.make({
          ...target,
          generation: Target.fields.generation.make(1),
        });
        const before = yield* Clock.currentTimeMillis;
        if (scenario === "pending") yield* command("stop/provider");
        const delivery = yield* send(
          runner,
          yield* encode({ action: "Deliver", target }),
          execution,
        );
        expect(delivery.status).toBe(scenario === "pending" ? 503 : 200);
        const prior = yield* inspect;
        expect(prior.count).toBe(3);
        if (scenario === "pending") expect(prior.pending).toEqual(first);
        else expect(prior.applied).toEqual(first);
        const observedAt = yield* Clock.currentTimeMillis;
        const current = yield* Schema.decodeEffect(Report)({
          observer,
          observedAt,
          target: first,
          healthy: false,
        });
        const body = yield* report(current);
        const submit = send(token, body, path);
        if (scenario === "failure") {
          for (const forged of [
            { ...current, observedAt: before - 1 },
            { ...current, observedAt: observedAt + 60000 },
            { ...current, observer: "service:runner.access" },
            { ...current, target },
            { ...current, target: { ...first, operation: "foreign" } },
            {
              ...current,
              target: {
                ...first,
                plan: { ...first.plan, release: "f".repeat(64) },
              },
            },
            { ...current, unverified: true },
          ])
            expect((yield* send(token, yield* json(forged), path)).ok).toBe(
              false,
            );
          expect(yield* inspect).toEqual(prior);
          const accepted = yield* submit;
          expect(accepted.status).toBe(200);
          expect(yield* Effect.promise<unknown>(() => accepted.json())).toEqual(
            { operation: target.operation, generation: 1, result: "failed" },
          );
          yield* runtime.restart;
          const settled = yield* inspect;
          expect(settled).toMatchObject({
            count: 4,
            applied: first,
            state: { _tag: "idle", generation: 1, failed: true, live: null },
          });
          // A new signed request can recover the old decision, even after
          // this sample would be too stale for a new observation.
          yield* command("late", String(observedAt + 30001));
          expect((yield* submit).status).toBe(200);
          expect(
            (yield* send(
              token,
              yield* report({ ...current, healthy: true }),
              path,
            )).status,
          ).toBe(409);
          expect(yield* inspect).toEqual(settled);
          return;
        }
        switch (scenario) {
          case "hold":
            yield* command("freeze");
            break;
          case "desired": {
            const store = yield* runtime.bucket;
            yield* Effect.promise(() => store.delete(pointerKey(scope)));
            break;
          }
          case "origin": {
            const origin = yield* runtime.origin;
            yield* Effect.promise(() => origin.delete(originKey(scope)));
            break;
          }
          case "late":
            yield* command("late-commit", String(observedAt + 30001));
            break;
          case "expired":
            yield* command("late-commit", String(observedAt + 60000));
            break;
          case "lost":
            yield* command("lose-reservation");
            break;
          case "pending":
            break;
        }
        yield* runtime.restart;
        const refused = yield* submit;
        expect(refused.ok).toBe(false);
        if (scenario === "late") expect(refused.status).toBe(409);
        if (scenario === "expired") expect(refused.status).toBe(403);
        expect(yield* inspect).toEqual(prior);
      }),
    )(),
  60000,
);
