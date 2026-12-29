import { expect, test } from "bun:test";
import { ok } from "node:assert";

import { Array, type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessDeploymentRetirement,
  DeploymentRegistration,
  DeploymentTrace,
} from "../src/hosts/preview-deployment-retirement.ts";
import type { RetirementError } from "../src/hosts/preview-retirement.ts";
import {
  registration,
  evidence,
  retained,
  surviving,
  absence,
  absent,
  retired,
  sibling,
  replacement,
} from "./preview-retirement-fixture.ts";
import { start, trace, trial } from "./preview-revocation-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<
    "WorkerPreviewDeploymentId",
    typeof DeploymentRegistration.Type.sibling.deploymentId
  >,
  Has<
    "WorkerPreviewDeploymentId",
    (typeof DeploymentTrace.Type.vacancy.results)[number]["queried"]["deploymentId"]
  >,
];

const bindings = Array.map(trial.routes, (route) => ({
  route,
  candidateId: trial.retired.candidateId,
  deploymentId: "a-" + route.generation,
}));
function active(entry: typeof sibling, origin: string) {
  return {
    candidateId: entry.candidateId,
    previewId: entry.previewId,
    generation: entry.generation,
    backend: entry.resources.backend,
    origin,
    deploymentId: "d-" + entry.previewId,
    deploymentOrigin: "https://d-" + entry.previewId + ".example.org",
  };
}
const edge = {
  backend: registration,
  retired: bindings,
  sibling: active(sibling, trial.sibling.origin),
  replacement: active(replacement, trial.retired.origin),
} satisfies typeof DeploymentRegistration.Encoded;
const { context } = trial;
const owned = {
  at: start + 29,
  context,
  retired: bindings,
  sibling: edge.sibling,
};
const vacancy = {
  at: start + 65,
  context,
  previewId: retired.previewId,
  preview: absent,
  results: Array.map(
    bindings,
    (queried) =>
      ({ queried, deployment: absent, origin: "verified-vacant" }) as const,
  ),
} as const;
const final = {
  ...vacancy,
  at: start + 145,
  sibling: edge.sibling,
  replacement: edge.replacement,
  results: Array.map(
    vacancy.results,
    (row) =>
      ({
        ...row,
        origin:
          row.queried.route.kind === "preview"
            ? "verified-rebound"
            : row.origin,
      }) as const,
  ),
};
const observations = {
  backend: evidence,
  ownership: owned,
  vacancy,
  retained: final,
} satisfies typeof DeploymentTrace.Encoded;

const reject = Effect.fnUntraced(function* (
  reason: RetirementError["reason"],
  changes: object,
  source: unknown = edge,
) {
  const err = yield* Effect.flip(
    assessDeploymentRetirement(source, { ...observations, ...changes }),
  );
  expect(err.reason).toBe(reason);
});

test("require every deployment, stable name and alternate before and after hostname reuse", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(surviving.completedAt);
    const result = yield* assessDeploymentRetirement(edge, observations);
    expect(Object.keys(result).sort()).toEqual([
      "advisory",
      "observedAt",
      "run",
    ]);
    expect(result).toMatchObject({
      advisory: true,
      run: context.run,
      observedAt: surviving.completedAt,
    });
    expect(
      yield* Schema.encodeEffect(DeploymentRegistration)(
        yield* Schema.decodeEffect(DeploymentRegistration)(edge),
      ),
    ).toEqual(edge);
    expect(
      yield* Schema.encodeEffect(DeploymentTrace)(
        yield* Schema.decodeEffect(DeploymentTrace)(observations),
      ),
    ).toEqual(observations);
    for (const [key, snapshot] of [
      ["vacancy", vacancy],
      ["retained", final],
    ] as const) {
      const revise = (patch: object) => ({ [key]: { ...snapshot, ...patch } });
      yield* reject("evidence", revise({ preview: "requested" }));
      yield* reject(
        "ownership",
        revise({ results: [...snapshot.results, snapshot.results[0]] }),
      );
      yield* reject(
        "ownership",
        revise({ results: snapshot.results.toReversed() }),
      );
      yield* reject("ownership", revise({ previewId: sibling.previewId }));
      for (const [i, row] of snapshot.results.entries()) {
        const changed = (patch: object) =>
          revise({
            results: snapshot.results.map((entry, index) =>
              index === i ? { ...row, ...patch } : entry,
            ),
          });
        yield* reject(
          "ownership",
          revise({
            results: snapshot.results.filter((_, index) => index !== i),
          }),
        );
        yield* reject(
          "ownership",
          changed({
            queried: {
              ...row.queried,
              deploymentId: edge.sibling.deploymentId,
            },
          }),
        );
        yield* reject(
          "ownership",
          changed({
            origin:
              row.origin === "verified-rebound"
                ? "verified-vacant"
                : "verified-rebound",
          }),
        );
        for (const status of [
          "present",
          "unknown",
          "requested",
          403,
          404,
          500,
          undefined,
        ])
          for (const field of ["origin", "deployment"])
            yield* reject("evidence", changed({ [field]: status }));
      }
    }
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("registration binds one distinct provider ID to each deployment generation and current sibling and replacement", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(surviving.completedAt);
    for (const id of ["", "other/preview", "X", "x".repeat(129)])
      yield* reject(
        "registration",
        {},
        { ...edge, sibling: { ...edge.sibling, deploymentId: id } },
      );
    for (const deploymentId of [
      edge.sibling.deploymentId,
      bindings[0].deploymentId,
      trial.context.worker,
      retired.resources.namespace,
      sibling.resources.secret,
    ])
      yield* reject(
        "registration",
        {},
        { ...edge, replacement: { ...edge.replacement, deploymentId } },
      );
    for (const deploymentOrigin of [
      trial.apiOrigin,
      trial.sibling.origin,
      edge.sibling.deploymentOrigin,
      ...trial.routes.map((route) => route.origin),
    ])
      yield* reject(
        "registration",
        {},
        { ...edge, replacement: { ...edge.replacement, deploymentOrigin } },
      );
    ok(bindings[1] && bindings[2] && bindings[3] && bindings[4]);
    for (const patch of [
      { retired: bindings.slice(1) },
      { retired: bindings.with(0, bindings[1]) },
      {
        retired: bindings.with(2, {
          ...bindings[2],
          deploymentId: bindings[3].deploymentId,
        }),
      },
      {
        retired: bindings.with(4, {
          ...bindings[4],
          deploymentId: bindings[3].deploymentId,
        }),
      },
      {
        retired: bindings.map((entry) => ({
          ...entry,
          candidateId: sibling.candidateId,
        })),
      },
      { sibling: edge.replacement },
      { replacement: { ...edge.replacement, generation: retired.generation } },
      { replacement: { ...edge.replacement, origin: trial.sibling.origin } },
      { sibling: { ...edge.sibling, backend: retired.resources.backend } },
    ])
      yield* reject("registration", {}, { ...edge, ...patch });
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("independently reconcile ownership and both surviving bindings in the same trial", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(surviving.completedAt);
    for (const [key, snapshot] of [
      ["ownership", owned],
      ["vacancy", vacancy],
      ["retained", final],
    ] as const)
      for (const patch of [
        { worker: "other" },
        { account: "0".repeat(32) },
        { run: "1".repeat(64) },
      ])
        yield* reject("ownership", {
          [key]: { ...snapshot, context: { ...context, ...patch } },
        });
    for (const patch of [
      { ownership: { ...owned, sibling: edge.replacement } },
      { ownership: { ...owned, retired: bindings.slice(1) } },
      {
        ownership: {
          ...owned,
          retired: bindings.map((entry) => ({
            ...entry,
            deploymentId: "foreign",
          })),
        },
      },
      { retained: { ...final, sibling: edge.replacement } },
      {
        retained: {
          ...final,
          replacement: {
            ...edge.replacement,
            deploymentOrigin: "https://other.example.org",
          },
        },
      },
    ])
      yield* reject("ownership", patch);
    yield* reject("evidence", {
      retained: { ...final, token: "PRIVATE-CANARY" },
    });
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("check the edge in order and require the complete backend trial and fresh sibling read", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(surviving.completedAt);
    for (const at of [trace.beforeRemoval.completedAt, trace.removal.at])
      yield* reject("timing", { ownership: { ...owned, at } });
    for (const at of [trace.absence.at, trace.replacement.at])
      yield* reject("timing", { vacancy: { ...vacancy, at } });
    for (const at of [retained.at, surviving.startedAt])
      yield* reject("timing", { retained: { ...final, at } });
    yield* reject("ownership", {
      backend: { ...evidence, absence: { ...absence, queried: sibling } },
    });
    yield* reject("revocation", {
      backend: {
        ...evidence,
        revocation: {
          ...trace,
          afterRemoval: {
            ...trace.afterRemoval,
            routes: trace.afterRemoval.routes.slice(1),
          },
        },
      },
    });
    yield* reject("sibling", {
      backend: {
        ...evidence,
        surviving: { ...surviving, stack: trial.retired },
      },
    });
    yield* reject("sibling", {
      backend: {
        ...evidence,
        surviving: {
          ...surviving,
          stack: { ...trial.sibling, dataDigest: trial.retired.dataDigest },
        },
      },
    });
    yield* TestClock.setTime(trace.before.startedAt + 60001);
    yield* reject("timing", {});
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
