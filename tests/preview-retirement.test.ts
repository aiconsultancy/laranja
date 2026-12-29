import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessBackendRetirement,
  RetirementRegistration,
  RetirementTrace,
  type RetirementError,
} from "../src/hosts/preview-retirement.ts";
import {
  destination,
  retired,
  sibling,
  replacement,
  inventory,
  registration,
  results,
  absent,
  ownership,
  absence,
  retained,
  surviving,
  evidence,
} from "./preview-retirement-fixture.ts";
import { trace, trial } from "./preview-revocation-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Inventory = typeof RetirementRegistration.Type.inventory;
type Target = Inventory["destination"];
type Resources = Inventory["retired"]["resources"];
export type Contract = [
  Has<"PreviewClusterId", Target["cluster"]>,
  Has<"PreviewTunnelId", Target["tunnel"]>,
  Has<"PreviewDatabaseServerId", Target["databaseServer"]>,
  Has<"PreviewNamespaceName", Resources["namespace"]>,
  Has<"PreviewNamespaceUid", Resources["namespaceUid"]>,
  Has<"PreviewWorkloadUid", Resources["workload"]>,
  Has<"PreviewVolumeUid", Resources["volume"]>,
  Has<"PreviewRunnerUid", Resources["runner"]>,
  Has<"PreviewSecretUid", Resources["secret"]>,
  Has<"PreviewVpcServiceId", Resources["vpcService"]>,
  Has<"PreviewTunnelRouteId", Resources["tunnelRoute"]>,
  Has<"PreviewDatabaseRoleId", Resources["databaseRole"]>,
  Has<"PreviewCredentialId", Resources["credential"]>,
  Has<"PreviewBackendId", Resources["backend"]>,
  Has<"PreviewStoreId", Resources["storeId"]>,
  Has<"RevocationTrialTime", typeof RetirementTrace.Type.absence.at>,
];

const refuse = Effect.fnUntraced(function* (
  reason: RetirementError["reason"],
  changes: object,
  source: unknown = registration,
) {
  const error = yield* Effect.flip(
    assessBackendRetirement(source, { ...evidence, ...changes }),
  );
  expect(error.reason).toBe(reason);
});

test("recheck the full denial trace before confirming the registered backend footprint and sibling read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(surviving.completedAt);
      const result = yield* assessBackendRetirement(registration, evidence);
      expect(result).toMatchObject({
        advisory: true,
        run: trial.context.run,
        observedAt: surviving.completedAt,
      });
      expect(Object.keys(result).sort()).toEqual([
        "advisory",
        "observedAt",
        "run",
      ]);
      expect(
        yield* Schema.encodeEffect(RetirementRegistration)(
          yield* Schema.decodeEffect(RetirementRegistration)(registration),
        ),
      ).toEqual(registration);
      expect(
        yield* Schema.encodeEffect(RetirementTrace)(
          yield* Schema.decodeEffect(RetirementTrace)(evidence),
        ),
      ).toEqual(evidence);
      yield* refuse("evidence", { revocation: { ...result, revoked: true } });
      yield* refuse("revocation", {
        revocation: {
          ...trace,
          afterRemoval: {
            ...trace.afterRemoval,
            routes: trace.afterRemoval.routes.slice(1),
          },
        },
      });
      yield* refuse("revocation", {
        revocation: {
          ...trace,
          replacement: { ...trace.replacement, at: trace.absence.at },
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("an omitted lookup, failed read, surviving resource or substituted ID keeps retirement unverified", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(surviving.completedAt);
      for (const [key, other] of Object.entries(replacement.resources)) {
        const wrong = {
          ...retired,
          resources: { ...retired.resources, [key]: other },
        };
        yield* refuse("evidence", {
          absence: {
            ...absence,
            queried: {
              ...retired,
              resources: { ...retired.resources, [key]: "../other" },
            },
          },
        });
        yield* refuse("ownership", { absence: { ...absence, queried: wrong } });
        yield* refuse("ownership", {
          ownership: {
            ...ownership,
            present: { ...inventory, retired: wrong },
          },
        });
        yield* refuse(
          "registration",
          {},
          { trial, inventory: { ...inventory, retired: wrong } },
        );
        for (const status of [
          "unknown",
          "present",
          "failed",
          404,
          true,
          undefined,
        ])
          yield* refuse("evidence", {
            absence: { ...absence, results: { ...results, [key]: status } },
          });
        const partial = Object.fromEntries(
          Object.entries(results).filter(([field]) => field !== key),
        );
        yield* refuse("evidence", {
          absence: { ...absence, results: partial },
        });
      }
      yield* refuse("evidence", {
        absence: { ...absence, results: { ...results, extra: absent } },
      });
      yield* refuse("evidence", {
        absence: {
          ...absence,
          queried: {
            ...retired,
            resources: { ...retired.resources, namespaceUid: "wrong" },
          },
        },
      });
      yield* refuse("evidence", {
        absence: {
          ...absence,
          queried: {
            ...retired,
            resources: { ...retired.resources, namespace: "default" },
          },
        },
      });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("keep scope, original ownership, the sibling and the replacement independent", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(surviving.completedAt);
      const context = { ...trial.context, run: "0".repeat(64) };
      const changed = { ...destination, context };
      for (const patch of [
        { destination: changed },
        {
          destination: {
            ...destination,
            tunnel: retired.resources.tunnelRoute,
          },
        },
        { destination: { ...destination, cluster: sibling.previewId } },
        {
          destination: {
            ...destination,
            databaseServer: replacement.resources.storeId,
          },
        },
        {
          retired: {
            ...retired,
            resources: {
              ...retired.resources,
              credential: trial.context.worker,
            },
          },
        },
        { replacement: { ...replacement, generation: retired.generation } },
        { replacement: { ...replacement, candidateId: sibling.candidateId } },
        { sibling: { ...sibling, previewId: replacement.previewId } },
        { retired: { ...retired, generation: retired.generation - 1 } },
        {
          retired: {
            ...retired,
            resources: {
              ...retired.resources,
              workload: sibling.resources.secret,
            },
          },
        },
        {
          retired: {
            ...retired,
            resources: {
              ...retired.resources,
              volume: retired.resources.runner,
            },
          },
        },
      ])
        yield* refuse(
          "registration",
          {},
          { trial, inventory: { ...inventory, ...patch } },
        );
      for (const key of ["cluster", "tunnel", "databaseServer"])
        yield* refuse("evidence", {
          absence: { ...absence, destination: { ...destination, [key]: "" } },
        });
      for (const revised of [
        changed,
        { ...destination, cluster: "other" },
        { ...destination, tunnel: "other" },
        { ...destination, databaseServer: "other" },
      ]) {
        yield* refuse("ownership", {
          absence: { ...absence, destination: revised },
        });
        yield* refuse("ownership", {
          retained: {
            ...retained,
            present: { ...retained.present, destination: revised },
          },
        });
      }
      for (const queried of [
        sibling,
        replacement,
        { ...retired, candidateId: sibling.candidateId },
        { ...retired, generation: replacement.generation },
      ])
        yield* refuse("ownership", { absence: { ...absence, queried } });
      for (const key of ["sibling", "replacement"]) {
        const present = { ...retained.present, [key]: retired };
        yield* refuse("ownership", { retained: { ...retained, present } });
      }
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("all provider snapshots follow revocation and precede a fresh authorised sibling read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(surviving.completedAt);
      for (const patch of [
        { ownership: { ...ownership, at: trace.surviving.completedAt } },
        { absence: { ...absence, at: ownership.at } },
        { retained: { ...retained, at: absence.at } },
        { surviving: trace.surviving },
        { surviving: { ...surviving, startedAt: retained.at } },
        { surviving: { ...surviving, startedAt: surviving.completedAt } },
        { revocation: { ...trace, sessionExpiresAt: surviving.completedAt } },
      ])
        yield* refuse("timing", patch);
      for (const patch of [
        { actor: trial.context.controlRef },
        { run: "a".repeat(64) },
        { stack: trial.retired },
        { stack: { ...trial.sibling, dataDigest: trial.retired.dataDigest } },
        { target: trial.operations.health },
      ])
        yield* refuse("sibling", { surviving: { ...surviving, ...patch } });
      for (const status of [403, 500, "timeout"])
        yield* refuse("evidence", { surviving: { ...surviving, status } });
      yield* TestClock.setTime(surviving.completedAt - 1);
      yield* refuse("timing", {});
      yield* TestClock.setTime(trace.before.startedAt + 60_000);
      const boundary = yield* assessBackendRetirement(registration, evidence);
      expect(boundary).toMatchObject({ observedAt: surviving.completedAt });
      yield* TestClock.setTime(trace.before.startedAt + 60_001);
      yield* refuse("timing", {});
    }).pipe(Effect.provide(TestClock.layer())),
  ));
