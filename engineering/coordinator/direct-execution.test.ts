import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import { Target } from "./delivery.ts";
import { manifestKey, pointerKey } from "./desired.ts";
import { DirectExecution } from "./direct-execution.ts";
import { scope } from "./direct-folder-fixture.ts";
import { fixture, json, rehearsal } from "./direct-test-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { originKey } from "./static-origin.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(DirectExecution));
const path = "/_direct-run";
const deliveryState = Schema.Struct({
  pending: Schema.optionalKey(Target),
  applied: Schema.NullOr(Target),
  appliedAt: Schema.optionalKey(Schema.Natural),
});
const firstTarget = (target: typeof Target.Type) =>
  Target.make({
    ...target,
    generation: Target.fields.generation.make(1),
  });
const inspectDelivery = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
) {
  const reply = yield* runtime.request(
    scope,
    new Request("https://fixture.invalid/inspect"),
  );
  return yield* Schema.decodeEffect(Schema.fromJsonString(deliveryState))(
    yield* Effect.promise(() => reply.text()),
  );
});
test(
  "only the runner starts and delivers the independently approved archive through the static origin",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const { owner, reviewer, send, reserve, approve, target } =
        yield* fixture(runtime, keys);
      const runner = yield* keys.token("service:runner.access");
      const start = yield* encode({ action: "Start", target });
      const deliver = yield* encode({ action: "Deliver", target });
      const begin = send(runner, start, path);
      expect((yield* send(owner, reserve)).status).toBe(200);
      expect((yield* begin).status).toBe(409);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      for (const token of [
        owner,
        reviewer,
        yield* keys.token("service:another.access"),
      ])
        expect((yield* send(token, start, path)).status).toBe(403);
      expect((yield* send(runner, deliver, path)).status).toBe(409);
      expect(
        (yield* send(
          runner,
          yield* json({
            action: "Start",
            target: { ...target, operation: "other" },
          }),
          path,
        )).status,
      ).toBe(403);
      const accepted = yield* begin;
      expect(accepted.status).toBe(200);
      expect(yield* Effect.promise<unknown>(() => accepted.json())).toEqual({
        operation: target.operation,
        generation: 1,
        result: "executing",
      });
      yield* runtime.restart;
      expect((yield* begin).status).toBe(200);
      const origin = yield* runtime.origin;
      const store = yield* runtime.bucket;
      expect(
        yield* Effect.promise(() => origin.head(originKey(scope))),
      ).toBeNull();
      expect((yield* send(owner, deliver, path)).status).toBe(409);
      expect(
        yield* Effect.promise(() => store.head(pointerKey(scope))),
      ).toBeNull();
      const reply = yield* send(runner, deliver, path);
      expect(reply.status).toBe(200);
      const live = { ...target, generation: 1 };
      expect(yield* Effect.promise<unknown>(() => reply.json())).toEqual(live);
      const current = yield* Effect.promise(() => origin.get(originKey(scope)));
      if (!current) return yield* Effect.die("missing origin");
      expect(yield* Effect.promise<unknown>(() => current.json())).toEqual(
        live,
      );
      const version = current.version;
      yield* runtime.restart;
      expect((yield* send(runner, deliver, path)).status).toBe(200);
      const reopened = yield* runtime.origin;
      expect(
        (yield* Effect.promise(() => reopened.head(originKey(scope))))?.version,
      ).toBe(version);
    }),
  ),
  30000,
);

for (const fault of [
  "manifest",
  "pointer",
  "provider",
  "hold",
  "archive",
  "revoked",
] as const)
  test(
    fault === "revoked"
      ? "a replaced registration refuses Start"
      : "signed direct delivery across " + fault,
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const {
          owner,
          reviewer,
          send,
          reserve,
          approve,
          target,
          install,
          registration,
        } = yield* fixture(runtime, keys);
        const runner = yield* keys.token("service:runner.access");
        const start = yield* encode({ action: "Start", target });
        const deliver = yield* encode({ action: "Deliver", target });
        const control = Effect.fnUntraced(function* (operation: string) {
          expect(
            (yield* runtime.request(
              scope,
              new Request("https://fixture.invalid/" + operation, {
                method: "POST",
              }),
            )).status,
          ).toBe(200);
        });
        expect((yield* send(owner, reserve)).status).toBe(200);
        expect((yield* send(reviewer, approve)).status).toBe(200);
        if (fault === "revoked") {
          yield* install({
            ...registration,
            policyVersion: "v2",
            rules: { ...registration.rules, revoked: [registration.reviewer] },
          });
          expect((yield* send(runner, start, path)).status).toBe(403);
        } else {
          expect((yield* send(runner, start, path)).status).toBe(200);
        }
        if (fault === "revoked" || fault === "hold" || fault === "archive") {
          if (fault === "hold") yield* control("freeze");
          if (fault === "archive") {
            const store = yield* runtime.bucket;
            const files = yield* Effect.promise(() => store.list());
            const file = files.objects.find((obj) =>
              obj.key.endsWith("/assets/" + target.plan.release),
            );
            if (!file) return yield* Effect.die("archive missing");
            yield* Effect.promise(() => store.put(file.key, "{}"));
          }
          yield* runtime.restart;
          expect((yield* send(runner, deliver, path)).ok).toBe(false);
          const store = yield* runtime.bucket;
          const origin = yield* runtime.origin;
          expect(
            yield* Effect.promise(() => store.head(pointerKey(scope))),
          ).toBeNull();
          expect(
            yield* Effect.promise(() => origin.head(originKey(scope))),
          ).toBeNull();
          return;
        }
        yield* control("stop/" + fault);
        expect((yield* send(runner, deliver, path)).status).toBe(503);
        const store = yield* runtime.bucket;
        const origin = yield* runtime.origin;
        const pointer = (yield* Effect.promise(() =>
          store.head(pointerKey(scope)),
        ))?.version;
        const switched = (yield* Effect.promise(() =>
          origin.head(originKey(scope)),
        ))?.version;
        expect(Boolean(pointer)).toBe(fault !== "manifest");
        expect(Boolean(switched)).toBe(fault === "provider");
        expect(yield* inspectDelivery(runtime)).toEqual(
          switched
            ? { pending: firstTarget(target), applied: null }
            : { applied: null },
        );
        yield* runtime.restart;
        yield* control("stop/none");
        expect((yield* send(runner, deliver, path)).status).toBe(200);
        const refreshed = yield* runtime.origin;
        const desired = yield* runtime.bucket;
        const current = yield* Effect.promise(() =>
          refreshed.get(originKey(scope)),
        );
        if (!current) return yield* Effect.die("no origin");
        expect(yield* Effect.promise<unknown>(() => current.json())).toEqual({
          ...target,
          generation: 1,
        });
        if (switched) expect(current.version).toBe(switched);
        const acknowledged = yield* inspectDelivery(runtime);
        expect(acknowledged.applied).toEqual(firstTarget(target));
        expect(acknowledged.pending).toBeUndefined();
        expect(acknowledged.appliedAt).toBeGreaterThan(0);
        if (pointer)
          expect(
            (yield* Effect.promise(() => desired.head(pointerKey(scope))))
              ?.version,
          ).toBe(pointer);
      }),
    ),
    30000,
  );

for (const expires of ["Start", "Request", "Approve"] as const)
  test(
    "late runner retries cannot renew " + expires + " after writing desired",
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const { expiry, owner, reviewer, send, reserve, approve, target } =
          yield* fixture(runtime, keys, expires === "Approve" ? -5 : 10);
        const exp = expires === "Request" ? expiry : expiry - 5;
        const runner = yield* keys.token("service:runner.access", {
          exp: expires === "Start" ? exp : expiry + 15,
        });
        const fresh = yield* keys.token("service:runner.access");
        const start = yield* encode({ action: "Start", target });
        const deliver = yield* encode({ action: "Deliver", target });
        expect((yield* send(owner, reserve)).status).toBe(200);
        expect((yield* send(reviewer, approve)).status).toBe(200);
        expect((yield* send(runner, start, path)).status).toBe(200);
        const control = (name: string, body = "") =>
          runtime.request(
            scope,
            new Request("https://fixture.invalid/" + name, {
              method: "POST",
              body,
            }),
          );
        expect((yield* control("stop/pointer")).status).toBe(200);
        expect((yield* send(fresh, deliver, path)).status).toBe(503);
        yield* runtime.restart;
        expect((yield* control("stop/none")).status).toBe(200);
        expect((yield* control("late", String(exp * 1000))).status).toBe(200);
        const store = yield* runtime.bucket;
        const origin = yield* runtime.origin;
        const copy = yield* Effect.promise(() => store.head(pointerKey(scope)));
        expect(copy).not.toBeNull();
        for (const body of [start, deliver])
          expect((yield* send(fresh, body, path)).status).toBe(403);
        expect(
          (yield* Effect.promise(() => store.head(pointerKey(scope))))?.version,
        ).toBe(copy?.version);
        expect(
          yield* Effect.promise(() => origin.head(originKey(scope))),
        ).toBeNull();
      }),
    ),
    30000,
  );

test(
  "Start refuses an existing gateway release, desired pointer, first manifest or origin",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const { owner, reviewer, send, reserve, approve, target, inspect } =
        yield* fixture(runtime, keys);
      const runner = yield* keys.token("service:runner.access");
      const start = yield* encode({ action: "Start", target });
      expect((yield* send(owner, reserve)).status).toBe(200);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      const store = yield* runtime.bucket;
      const origin = yield* runtime.origin;
      const first = firstTarget(target);
      const bytes = yield* json(first);
      for (const [bucket, key] of [
        [store, "release"],
        [store, pointerKey(scope)],
        [store, manifestKey(first)],
        [origin, originKey(scope)],
      ] as const) {
        const saved = yield* Effect.promise(() => bucket.put(key, bytes));
        expect((yield* send(runner, start, path)).status).toBe(409);
        expect((yield* inspect).state._tag).toBe("approved");
        expect((yield* Effect.promise(() => bucket.head(key)))?.version).toBe(
          saved?.version,
        );
        yield* Effect.promise(() => bucket.delete(key));
      }
      expect((yield* send(runner, start, path)).status).toBe(200);
    }),
  ),
  30000,
);

for (const interruption of ["late-commit", "freeze"] as const)
  test(
    "retain a pending switch across " + interruption,
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const { owner, reviewer, send, reserve, approve, target, expiry } =
          yield* fixture(runtime, keys);
        const exp = expiry - 5;
        const runner = yield* keys.token("service:runner.access", { exp });
        const start = yield* encode({ action: "Start", target });
        const deliver = yield* encode({ action: "Deliver", target });
        const control = (name: string, body = "") =>
          runtime.request(
            scope,
            new Request("https://fixture.invalid/" + name, {
              method: "POST",
              body,
            }),
          );
        expect((yield* send(owner, reserve)).status).toBe(200);
        expect((yield* send(reviewer, approve)).status).toBe(200);
        expect((yield* send(runner, start, path)).status).toBe(200);
        if (interruption === "late-commit") {
          expect(
            (yield* control("late-commit", String(exp * 1000))).status,
          ).toBe(200);
          expect((yield* send(runner, deliver, path)).status).toBe(403);
        } else {
          expect((yield* control("stop/provider")).status).toBe(200);
          expect((yield* send(runner, deliver, path)).status).toBe(503);
          expect((yield* control("stop/none")).status).toBe(200);
          expect((yield* control("freeze")).status).toBe(200);
        }
        const before = yield* runtime.origin;
        const version = (yield* Effect.promise(() =>
          before.head(originKey(scope)),
        ))?.version;
        expect(version).toBeDefined();
        yield* runtime.restart;
        const pending = { pending: firstTarget(target), applied: null };
        expect(yield* inspectDelivery(runtime)).toEqual(pending);
        expect((yield* send(runner, deliver, path)).status).toBe(403);
        expect(yield* inspectDelivery(runtime)).toEqual(pending);
        const after = yield* runtime.origin;
        expect(
          (yield* Effect.promise(() => after.head(originKey(scope))))?.version,
        ).toBe(version);
      }),
    ),
    30000,
  );
