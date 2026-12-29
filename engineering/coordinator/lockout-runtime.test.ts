import { expect, test } from "bun:test";

import { Effect } from "effect";

import { gatewayVersionBinding } from "../../src/hosts/gateway-version.ts";
import {
  gatewayProvider,
  operatorDirectory,
} from "../../tests/gateway-lockout-fixture.ts";
import { runLockoutProbe } from "../../tests/lockout-probe-fixture.ts";
import { activeGateway, executablePair } from "./lockout-runtime-fixture.ts";

test(
  "the restored module cannot confirm its version without the exported metadata binding",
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
      const gateway = yield* activeGateway(provider, retained);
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
      expect(result.checks.ownerSignIn.verdict).toBe("unknown");
      expect(result.outcome).not.toBe("passed");
      expect(provider.mutations).toEqual([]);
    }).pipe(Effect.scoped, Effect.runPromise),
  30000,
);
