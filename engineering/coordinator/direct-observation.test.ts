import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { manifestKey, pointerKey } from "./desired.ts";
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
  "manifest",
  "return",
  "pilot",
  "staged",
  "staged session",
  "rewind",
  "auth rewind",
  "staged grant",
  "origin",
  "late",
  "expired",
  "session",
  "boundary",
  "last millisecond",
  "lost",
  "journal gap",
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
        const validity = Math.floor(observedAt / 1000) + 20;
        const token = yield* keys.token(observer, {
          iat: Math.floor(before / 1000) - 1,
          exp: validity + 3600,
          ...(scenario === "session" ||
          scenario === "staged session" ||
          scenario === "failure"
            ? { exp: validity }
            : {}),
        });
        const current = yield* Schema.decodeEffect(Report)({
          observer,
          observedAt,
          target: first,
          healthy: false,
        });
        const body = yield* report(current);
        const submit = send(token, body, path);
        if (scenario === "failure") {
          for (const [forged, code] of [
            [{ ...current, observedAt: before - 1 }, 409],
            [{ ...current, observedAt: observedAt + 60000 }, 403],
            [{ ...current, observer: "service:runner.access" }, 403],
            [{ ...current, target }, 403],
            [{ ...current, target: { ...first, operation: "foreign" } }, 403],
            [
              {
                ...current,
                target: {
                  ...first,
                  plan: { ...first.plan, release: "f".repeat(64) },
                },
              },
              409,
            ],
            [{ ...current, unverified: true }, 400],
          ] as const)
            expect((yield* send(token, yield* json(forged), path)).status).toBe(
              code,
            );
          const fresh = yield* keys.token(observer, {
            iat: Math.floor(observedAt / 1000) + 1,
          });
          yield* command("late", String(observedAt + 2000));
          expect((yield* send(fresh, body, path)).status).toBe(403);
          expect(yield* inspect).toEqual(prior);
          const accepted = yield* submit;
          expect(accepted.status).toBe(200);
          const original = yield* Effect.promise(() => accepted.clone().text());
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
          const longer = yield* keys.token("user:owner", {
            iat: Math.floor(observedAt / 1000) - 1,
          });
          const view = send(longer, "{}", "/_direct-view");
          const check = Effect.fnUntraced(function* (
            health: "unknown" | "unhealthy",
          ) {
            const response = yield* view;
            expect(response.status).toBe(200);
            const result = yield* Schema.decodeEffect(
              Schema.fromJsonString(EnvironmentView),
            )(yield* Effect.promise(() => response.text()));
            expect(result).toMatchObject({
              observedAt,
              health,
              current: target.plan.release,
              actions: [],
              direct: { tests: "Not run" },
            });
            expect(result.history[0]?.result).toBe("failed");
            expect(result.blockers).toContain(
              "The independent check failed. Investigate before recovery.",
            );
            expect(
              result.blockers.includes(
                "The observation expired. Check the service independently.",
              ),
            ).toBe(health === "unknown");
          });
          yield* check("unhealthy");
          yield* command("late", String(observedAt + 29999));
          yield* check("unhealthy");
          yield* command("late-return", String(observedAt + 30000));
          yield* check("unknown");
          yield* command("late", String(observedAt + 30000));
          yield* check("unknown");
          yield* command("late-return", String(observedAt + 60000));
          expect((yield* view).status).toBe(403);
          yield* command("late-return", String(observedAt + 30001));
          expect(yield* inspect).toEqual(settled);
          // A new signed request can recover the old decision, even after
          // this sample would be too stale for a new observation.
          yield* command("late", String(observedAt + 30001));
          expect((yield* submit).status).toBe(403);
          const recovered = yield* send(fresh, body, path);
          expect(recovered.status).toBe(200);
          expect(yield* Effect.promise(() => recovered.clone().text())).toBe(
            original,
          );
          expect(
            yield* Effect.promise<unknown>(() => recovered.json()),
          ).toEqual({
            operation: target.operation,
            generation: 1,
            result: "failed",
          });
          expect((yield* send(runner, body, path)).status).toBe(403);
          expect(
            (yield* send(
              fresh,
              yield* report({ ...current, healthy: true }),
              path,
            )).status,
          ).toBe(409);
          yield* command("journal-fault");
          expect((yield* view).status).toBe(503);
          yield* command("late-return", String(observedAt + 60000));
          expect((yield* view).status).toBe(403);
          yield* command("journal-fault");
          yield* command("late-return", String(observedAt + 30001));
          const bucket = yield* runtime.bucket;
          yield* Effect.promise(() => bucket.put("release", "{}"));
          expect((yield* view).status).toBe(409);
          yield* Effect.promise(() => bucket.delete("release"));
          yield* Effect.promise(() => bucket.delete(manifestKey(first)));
          expect((yield* view).status).toBe(503);
          yield* command("late-return", String(observedAt + 60000));
          expect((yield* view).status).toBe(403);
          yield* command("late-return", String(observedAt + 30001));
          yield* command("freeze");
          expect((yield* send(fresh, body, path)).status).toBe(403);
          expect((yield* view).status).toBe(403);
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
          case "pilot": {
            const store = yield* runtime.bucket;
            yield* Effect.promise(() => store.put("release", "{}"));
            break;
          }
          case "return":
            yield* command("late-commit", String(observedAt + 29999));
            yield* command("late-return", String(observedAt + 30000));
            break;
          case "manifest": {
            const store = yield* runtime.bucket;
            yield* Effect.promise(() => store.delete(manifestKey(first)));
            break;
          }
          case "staged":
            yield* command("late-commit", String(observedAt + 29999));
            yield* command("late-staged", String(observedAt + 30000));
            break;
          case "staged session":
            yield* command("late-staged", String(validity * 1000));
            break;
          case "staged grant":
            yield* command("late-staged", String(observedAt + 60000));
            break;
          case "auth rewind":
            yield* command("late", String(observedAt + 29000));
            yield* command("late-auth", String(observedAt + 30500));
            yield* command("late-commit", String(observedAt + 29500));
            break;
          case "rewind":
            yield* command("late-staged", String(observedAt - 1));
            break;
          case "origin": {
            const origin = yield* runtime.origin;
            yield* Effect.promise(() => origin.delete(originKey(scope)));
            break;
          }
          case "late":
            yield* command("late-commit", String(observedAt + 30001));
            break;
          case "session":
            yield* command("late-commit", String(validity * 1000));
            break;
          case "last millisecond":
            yield* command("late-commit", String(observedAt + 29999));
            break;
          case "boundary":
            yield* command("late-commit", String(observedAt + 30000));
            break;
          case "expired":
            yield* command("late-commit", String(observedAt + 60000));
            break;
          case "journal gap":
            yield* command("drop/order:2");
            break;
          case "lost":
            yield* command("lose-reservation");
            break;
          case "pending":
            break;
        }
        yield* runtime.restart;
        const refusals = new Map([
          ["pending", 403],
          ["hold", 403],
          ["lost", 403],
          ["journal gap", 403],
          ["pilot", 409],
          ["desired", 503],
          ["manifest", 503],
          ["origin", 503],
        ]);
        const refusal = refusals.get(scenario);
        if (refusal) {
          const denied = yield* send(owner, "{}", "/_direct-view");
          expect(denied.status).toBe(refusal);
          expect(yield* Effect.promise(() => denied.text())).toBe("");
        }
        const reply = yield* submit;
        if (scenario === "return") {
          expect(reply.status).toBe(503);
          expect(yield* Effect.promise(() => reply.text())).toBe("");
          yield* runtime.restart;
          expect((yield* inspect).count).toBe(4);
          yield* command("late", String(observedAt + 30000));
          yield* command("late-commit", String(observedAt + 30000));
          const recovered = yield* submit;
          expect(recovered.status).toBe(200);
          expect(
            yield* Effect.promise<unknown>(() => recovered.json()),
          ).toEqual({
            operation: target.operation,
            generation: 1,
            result: "failed",
          });
          expect((yield* inspect).count).toBe(4);
          return;
        }
        if (scenario === "last millisecond") {
          expect(reply.status).toBe(200);
          expect((yield* inspect).count).toBe(4);
          yield* command("late-commit", String(observedAt + 60000));
          expect((yield* submit).status).toBe(403);
          return;
        }
        expect(reply.status).toBe(
          [
            "expired",
            "session",
            "hold",
            "lost",
            "journal gap",
            "staged session",
            "staged grant",
            "rewind",
            "auth rewind",
          ].includes(scenario)
            ? 403
            : 409,
        );
        yield* runtime.restart;
        expect(yield* inspect).toEqual(prior);
      }),
    )(),
  60000,
);
