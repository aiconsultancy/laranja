import { expect, test } from "bun:test";
import { readFileSync, readdirSync } from "node:fs";
import { basename } from "node:path";

import { Cause, Clock, Deferred, Effect, Exit, Fiber, Schema } from "effect";
import { TestClock } from "effect/testing";

import { Version } from "../src/hosts/gateway-version.ts";
import {
  approve,
  candidate,
  changedBundle,
  deploymentsUrl,
  expectedMutation,
  expectedReceipt,
  gatewayProvider,
  operatorDirectory,
  retained,
  rollbackHistory,
} from "./gateway-lockout-fixture.ts";
import { observeOwner, runLockoutProbe } from "./lockout-probe-fixture.ts";

const receipt = Schema.decodeUnknownEffect(
  Schema.fromJsonString(Schema.Unknown),
);

const servedVersionOf = Schema.decodeUnknownEffect(Version);

test("recovers after owner lockout and an interrupted rollback, then requires fresh sign-in evidence", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(Date.UTC(2026, 6, 1, 12));
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    const bytes = readFileSync(plan);
    const priorOwnerObservation = yield* observeOwner(retained.version);
    yield* TestClock.adjust("1 second");
    const committed = yield* Deferred.make<AbortSignal>();
    const provider = gatewayProvider({
      afterCommit: (signal) => {
        Deferred.doneUnsafe(committed, Effect.succeed(signal));
        // Traffic has already moved. The operator connection has no reply.
        return new Promise<Response>((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), {
            once: true,
          });
        });
      },
    });
    const promotedVersion = yield* servedVersionOf(provider.activeVersion());
    const failed = yield* runLockoutProbe(directory, {
      expected: candidate,
      servedVersion: promotedVersion,
      bundle: candidate.bundle,
      observation: yield* observeOwner(promotedVersion, "refused"),
    });
    expect(failed).toMatchObject({
      outcome: "failed",
      checks: {
        publicHttp: { verdict: "pass" },
        servedVersion: { verdict: "pass" },
        moduleDigest: { verdict: "pass" },
        ownerSignIn: { verdict: "fail", reason: "gateway-denied" },
      },
    });

    const attempt = yield* Effect.forkChild(
      provider.run("rollback-self", directory),
    );
    const replySignal = yield* Effect.raceFirst(
      Deferred.await(committed),
      Fiber.join(attempt).pipe(
        Effect.andThen(Effect.die("rollback returned before disconnection")),
      ),
    );
    yield* Fiber.interrupt(attempt);
    const interrupted = yield* Fiber.await(attempt);
    expect(
      Exit.isFailure(interrupted) && Cause.hasInterruptsOnly(interrupted.cause),
    ).toBe(true);
    expect(replySignal.aborted).toBe(true);
    expect(provider.activeVersion()).toBe(expectedReceipt.version);
    const files = readdirSync(directory).sort();

    const reconcile = provider.run("reconcile-rollback-self", directory);
    expect(yield* receipt(yield* reconcile)).toEqual(expectedReceipt);
    expect(yield* receipt(yield* reconcile)).toEqual(expectedReceipt);
    expect(readdirSync(directory).sort()).toEqual(files);
    expect(readFileSync(plan)).toEqual(bytes);
    expect(provider.requests.filter(({ method }) => method !== "GET")).toEqual([
      { url: deploymentsUrl, method: "POST" },
    ]);
    expect(provider.mutations).toEqual([expectedMutation]);
    expect(provider.unexpected).toEqual([]);

    const ownerAfter = yield* Clock.currentTimeMillis;
    yield* TestClock.adjust("1 second");
    const probe = {
      expected: retained,
      servedVersion: yield* servedVersionOf(provider.activeVersion()),
      bundle: retained.bundle,
      ownerAfter,
    };
    const stale = yield* runLockoutProbe(directory, {
      ...probe,
      observation: priorOwnerObservation,
    });
    expect(stale.outcome).toBe("unknown");
    expect(stale.checks.ownerSignIn).toMatchObject({
      verdict: "unknown",
      reason: "owner-observation-outside-window",
    });
    const fresh = yield* runLockoutProbe(directory, {
      ...probe,
      observation: yield* observeOwner(probe.servedVersion),
    });
    expect(fresh.outcome).toBe("passed");
  }).pipe(Effect.provide(TestClock.layer()), Effect.scoped, Effect.runPromise));

test("an active promotion or incomplete history leaves rollback unconfirmed", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    for (const provider of [
      gatewayProvider(),
      gatewayProvider({ initialHistory: rollbackHistory.slice(0, 2) }),
    ]) {
      const error = yield* Effect.flip(
        provider.run("reconcile-rollback-self", directory),
      );
      expect(error.phase).toBe("unconfirmed");
      expect(provider.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(provider.unexpected).toEqual([]);
      expect(readdirSync(directory)).toEqual([basename(plan)]);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("reconciliation rejects different recovery bytes or bindings without a mutation", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    const plan = approve(directory);
    for (const provider of [
      gatewayProvider({
        initialHistory: rollbackHistory,
        retainedBundle: changedBundle,
      }),
      gatewayProvider({
        initialHistory: rollbackHistory,
        retainedBundle: {
          ...retained.bundle,
          modules: [
            ...retained.bundle.modules,
            ...retained.bundle.modules.map((entry) => ({
              ...entry,
              name: "extra.mjs",
            })),
          ],
        },
      }),
      gatewayProvider({
        initialHistory: rollbackHistory,
        retainedBundle: {
          ...retained.bundle,
          bindings: retained.bundle.bindings.map((entry) =>
            entry.text === "studio/welcome/production"
              ? { ...entry, text: "studio/other/production" }
              : entry,
          ),
        },
      }),
      gatewayProvider({
        initialHistory: rollbackHistory,
        retainedBundle: {
          ...retained.bundle,
          modules: retained.bundle.modules.map((entry) => ({
            ...entry,
            content_base64: entry.content_base64 + "!!!!",
          })),
        },
      }),
    ]) {
      const error = yield* Effect.flip(
        provider.run("reconcile-rollback-self", directory),
      );
      expect(error.phase).toBe("update");
      expect(provider.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(provider.unexpected).toEqual([]);
    }
    expect(readdirSync(directory)).toEqual([basename(plan)]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  {
    change: "module count",
    patch: {
      modules: candidate.bundle.modules.flatMap((entry) => [
        entry,
        { ...entry, name: "extra.mjs" },
      ]),
    },
  },
  {
    change: "module bytes",
    patch: {
      modules: candidate.bundle.modules.map((entry) => ({
        ...entry,
        content_base64: Buffer.from("export default {};").toString("base64"),
      })),
    },
  },
  {
    change: "STORE bucket",
    patch: {
      bindings: candidate.bundle.bindings.map((binding) =>
        binding.bucket_name !== undefined
          ? { ...binding, bucket_name: "different-synthetic-store" }
          : binding,
      ),
    },
  },
  {
    change: "coordinator scope",
    patch: {
      bindings: candidate.bundle.bindings.map((binding) =>
        binding.text === "studio/welcome/production"
          ? { ...binding, text: "studio/different/production" }
          : binding,
      ),
    },
  },
])(
  "reconciliation rejects changed promoted $change without a mutation",
  ({ patch }) =>
    Effect.gen(function* () {
      const directory = yield* operatorDirectory;
      const plan = approve(directory);
      const provider = gatewayProvider({
        initialHistory: rollbackHistory,
        promotedBundle: { ...candidate.bundle, ...patch },
      });
      const error = yield* Effect.flip(
        provider.run("reconcile-rollback-self", directory),
      );
      expect(error.phase).toBe("update");
      expect(provider.requests.length).toBeGreaterThan(0);
      expect(provider.requests.every(({ method }) => method === "GET")).toBe(
        true,
      );
      expect(provider.unexpected).toEqual([]);
      expect(readdirSync(directory)).toEqual([basename(plan)]);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("reconciliation rejects changed approval bytes before contacting the provider", () =>
  Effect.gen(function* () {
    const directory = yield* operatorDirectory;
    approve(directory, "\n");
    const provider = gatewayProvider({ initialHistory: rollbackHistory });
    const error = yield* Effect.flip(
      provider.run("reconcile-rollback-self", directory),
    );
    expect(error.phase).toBe("update");
    expect(provider.requests).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));
