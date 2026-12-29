import { expect, test } from "bun:test";

import { Cause, Effect, Exit, Fiber } from "effect";

import { gatewayVersionBinding } from "../../src/hosts/gateway-version.ts";
import {
  gatewayProvider,
  operatorDirectory,
} from "../../tests/gateway-lockout-fixture.ts";
import { runLockoutProbe } from "../../tests/lockout-probe-fixture.ts";
import { Scope } from "./environment.ts";
import {
  activeGateway,
  executablePair,
  gatewayKeys,
  readGatewayResponse,
} from "./lockout-runtime-fixture.ts";
import { withRuntime } from "./runtime.ts";

test(
  "the restored module requires its exported coordinator and version metadata bindings",
  () =>
    Effect.gen(function* () {
      const { retained, rollbackHistory } = yield* executablePair;
      const provider = gatewayProvider({
        initialHistory: rollbackHistory,
        retainedBundle: {
          ...retained.bundle,
          bindings: retained.bundle.bindings.filter(
            (item) => item.name !== gatewayVersionBinding,
          ),
        },
      });
      const keys = yield* gatewayKeys;
      yield* withRuntime(
        (host) =>
          Effect.gen(function* () {
            for (const bindings of [
              [
                ...retained.bundle.bindings,
                { name: "ENVIRONMENT_EPOCH", type: "plain_text", text: "1" },
              ],
              [
                ...retained.bundle.bindings,
                ...retained.bundle.bindings.filter(
                  (item) => item.name === "ENVIRONMENTS",
                ),
              ],
              ...["namespace_id", "dispatch_namespace", "environment"].map(
                (key) =>
                  retained.bundle.bindings.map((binding) =>
                    binding.name === "ENVIRONMENTS"
                      ? { ...binding, [key]: "other" }
                      : binding,
                  ),
              ),
              retained.bundle.bindings.filter(
                (item) => item.name !== "ENVIRONMENTS",
              ),
              retained.bundle.bindings.map((item) =>
                item.text !== undefined
                  ? { ...item, text: "other/welcome/production" }
                  : item,
              ),
              retained.bundle.bindings.map((item) =>
                item.script_name !== undefined
                  ? { ...item, script_name: "other-writer" }
                  : item,
              ),
            ]) {
              const damaged = gatewayProvider({
                initialHistory: rollbackHistory,
                retainedBundle: { ...retained.bundle, bindings },
              });
              const exit = yield* Effect.exit(
                activeGateway(damaged, retained, host),
              );
              if (!Exit.isFailure(exit))
                return yield* Effect.die("accepted a different coordinator");
              expect(Cause.squash(exit.cause)).toBe(
                "unexpected synthetic coordinator binding",
              );
            }
            const gateway = yield* activeGateway(provider, retained, host);
            // Calls on another object and path must not evade the wrong-audience control.
            const path = "/_serving";
            const calls = [
              { scope: "studio/welcome/production", path, method: "POST" },
              { scope: "other/welcome/production", path, method: "POST" },
              { scope: "other/welcome/production", path, method: "POST" },
              { scope: "other/welcome/production", path, method: "GET" },
            ];
            for (const { scope, method } of calls)
              yield* host.request(
                Scope.make(scope),
                new Request("https://coordinator.invalid" + path, { method }),
              );
            expect(gateway.trace()).toEqual(calls);
            expect(gateway.trace()).toEqual([]);
            const observation = yield* gateway.observe;
            expect(observation).toMatchObject({
              kind: "identity",
              principal: "user:owner",
              read: true,
            });
            expect(observation).not.toHaveProperty("servedVersion");
            const result = yield* runLockoutProbe(yield* operatorDirectory, {
              observation,
              expected: retained,
              fetch: gateway.fetch,
              bundle: gateway.bundle,
            });
            expect(result.checks.servedVersion).toMatchObject({
              verdict: "unknown",
              reason: "unexpected-response",
              status: 503,
            });
            expect(result.checks.ownerSignIn).toMatchObject({
              verdict: "unknown",
              reason: "owner-observation-version-unconfirmed",
            });
            expect(result.outcome).toBe("unknown");
            expect(provider.mutations).toEqual([]);
          }),
        keys.jwks,
        undefined,
        "hold",
        keys.issuer,
      );
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);

test.each(["cancel", "switch"] as const)(
  "a delayed gateway body cannot survive a %s",
  (mode) =>
    Effect.gen(function* () {
      const reading = Promise.withResolvers<void>();
      const pending = Promise.withResolvers<ArrayBuffer>();
      let current = true;
      let aborted = false;
      const response = readGatewayResponse(
        (signal) =>
          Promise.resolve({
            status: 200,
            headers: new Headers(),
            arrayBuffer: () => {
              signal.addEventListener(
                "abort",
                () => {
                  aborted = true;
                  pending.reject(new Error("cancelled"));
                },
                { once: true },
              );
              reading.resolve();
              return pending.promise;
            },
          }),
        () => current,
      );
      const fiber = yield* response.pipe(Effect.forkChild);
      yield* Effect.promise(() => reading.promise);
      if (mode === "cancel") {
        yield* Fiber.interrupt(fiber);
        expect(aborted).toBe(true);
        return;
      }
      current = false;
      pending.resolve(new ArrayBuffer(0));
      const result = yield* Fiber.await(fiber);
      if (!Exit.isFailure(result)) return yield* Effect.die("stale response");
      expect(String(Cause.squash(result.cause))).toContain(
        "deployment changed during request",
      );
    }).pipe(Effect.runPromise),
);
