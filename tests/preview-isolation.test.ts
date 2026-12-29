import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessPreviewIsolation,
  IsolationRegistration,
  IsolationTrace,
  type IsolationError,
} from "../src/hosts/preview-isolation.ts";
import { start, trial } from "./preview-revocation-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Applied = typeof IsolationTrace.Type.applied;
export type Contract = [
  Has<"RevocationTrialId", Applied["run"]>,
  Has<"WorkerPreviewSubject", Applied["subject"]>,
  Has<"PreviewBackendId", Applied["destination"]["backend"]>,
  Has<"PreviewStoreId", Applied["destination"]["storeId"]>,
  Has<"PreviewApiAudience", typeof IsolationRegistration.Type.siblingAudience>,
  Has<"RevocationWriteDigest", Applied["target"]["bodyDigest"]>,
];

const { retired, sibling, operations, routes } = trial;
const { read, write } = operations;
const context = { ...trial.context, run: "8".repeat(64) };
const { run, sessionRef, controlRef, issuer } = context;
const registration = {
  trial: { ...trial, context },
  siblingApi: "https://private-b.example.org",
  siblingAudience: "api-b",
  siblingDeployment: "https://v1-b.example.org",
} satisfies typeof IsolationRegistration.Encoded;

function fixture(
  stack: typeof retired,
  apiOrigin: string,
  audience: string,
  deployment: string,
) {
  const { origin, dataDigest, ...identity } = stack;
  const rows = new Map([[read.path, dataDigest]]);
  const mutations: (typeof IsolationTrace.Encoded.audit.mutations)[number][] =
    [];
  const sample = (at: number) =>
    ({
      run,
      startedAt: start + at,
      completedAt: start + at + 2,
      status: 200,
      destination: { ...identity, apiOrigin, audience },
    }) as const;
  const worker = {
    actor: sessionRef,
    issuer,
    subject: "worker:edge:preview:" + stack.previewId,
  };
  return {
    mutations,
    snapshot(at: number) {
      const probe = () =>
        ({
          ...sample(at),
          target: read,
          mutationApplied: false,
          dataDigest: rows.get(read.path),
        }) as const;
      return {
        preview: { ...probe(), ...worker, origin },
        deployment: { ...probe(), ...worker, origin: deployment },
        control: {
          ...probe(),
          actor: controlRef,
          rowsAtPath: Number(rows.has(read.path)),
          marker: write.bodyDigest,
          markerRows: [...rows.values()].filter(
            (digest) => digest === write.bodyDigest,
          ).length,
        },
      };
    },
    put(at: number, route: string) {
      const mutationApplied = rows.get(write.path) !== write.bodyDigest;
      if (mutationApplied) {
        rows.set(write.path, write.bodyDigest);
        mutations.push({
          actor: sessionRef,
          origin: route,
          storeId: stack.storeId,
          at: start + at + 1,
          target: write,
        });
      }
      return {
        ...sample(at),
        ...worker,
        origin: route,
        target: write,
        mutationApplied,
        outOfScopeMutations: false,
      };
    },
  };
}

function observe() {
  const a = fixture(
    retired,
    trial.apiOrigin,
    context.audience,
    routes[1].origin,
  );
  const b = fixture(
    sibling,
    registration.siblingApi,
    registration.siblingAudience,
    registration.siblingDeployment,
  );
  const snapshot = (at: number) => ({
    retired: a.snapshot(at),
    sibling: b.snapshot(at),
  });
  const before = snapshot(1);
  const applied = a.put(10, retired.origin);
  const afterWrite = snapshot(20);
  const replay = a.put(30, routes[1].origin);
  const afterReplay = snapshot(40);
  return {
    registration,
    sessionStartedAt: start - 100,
    sessionExpiresAt: start + 1000,
    before,
    applied,
    afterWrite,
    replay,
    afterReplay,
    audit: {
      run,
      startedAt: start,
      completedAt: start + 60,
      bothActiveThroughout: true,
      allEffectsAccountedFor: true,
      stores: [retired.storeId, sibling.storeId],
      mutations: [...a.mutations, ...b.mutations],
    },
  };
}

const measured: unknown = observe();
const trace = Schema.decodeUnknownSync(IsolationTrace)(measured);
const { before, applied, replay, afterReplay, audit } = trace;
const refuse = Effect.fnUntraced(function* (
  reason: IsolationError["reason"],
  evidence: unknown,
  source: unknown = registration,
) {
  const error = yield* Effect.flip(assessPreviewIsolation(source, evidence));
  expect(error.reason).toBe(reason);
});

test("one PUT takes effect across both A URLs while B keeps its seed", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(audit.completedAt);
      const report = yield* assessPreviewIsolation(registration, measured);
      expect(report).toEqual({
        advisory: true,
        run: trace.registration.trial.context.run,
        observedAt: audit.completedAt,
      });
      expect(afterReplay.retired.control.markerRows).toBe(1);
      expect(afterReplay.sibling.control.markerRows).toBe(0);
      expect(afterReplay.sibling.control.dataDigest).toEqual(
        trace.before.sibling.control.dataDigest,
      );
      expect(measured).toEqual(
        yield* Schema.encodeEffect(IsolationTrace)(trace),
      );
      expect(
        yield* Schema.encodeEffect(IsolationRegistration)(
          yield* Schema.decodeEffect(IsolationRegistration)(registration),
        ),
      ).toEqual(registration);
      yield* TestClock.setTime(audit.completedAt - 1);
      yield* refuse("timing", trace);
      yield* TestClock.setTime(start + 60_000);
      yield* assessPreviewIsolation(registration, measured);
      yield* TestClock.setTime(start + 60_001);
      yield* refuse("timing", trace);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("pin two independent destinations and one current Deployment for each", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(audit.completedAt);
      for (const bad of [
        { siblingApi: context.client.issuer },
        { siblingApi: context.issuer },
        { siblingDeployment: context.issuer },
        { siblingApi: retired.origin },
        { siblingApi: registration.siblingDeployment },
        { siblingDeployment: routes[2].origin },
        { siblingDeployment: sibling.origin },
        { siblingAudience: context.audience },
        { siblingApi: registration.siblingApi + "/api" },
      ])
        yield* refuse("registration", trace, { ...registration, ...bad });
      const extra = { ...routes[1], origin: "https://other.example.org" };
      for (const bad of [
        { routes: routes.filter((route) => route !== routes[1]) },
        { routes: [...routes, extra] },
        { sibling: { ...sibling, backend: retired.backend } },
        { sibling: { ...sibling, storeId: retired.storeId.toUpperCase() } },
        { sibling: { ...sibling, previewId: retired.storeId } },
        { context: { ...context, controlRef: sessionRef } },
      ])
        yield* refuse("registration", trace, {
          ...registration,
          trial: { ...registration.trial, ...bad },
        });
      yield* refuse("identity", {
        ...trace,
        registration: {
          ...registration,
          siblingApi: "https://other.example.org",
        },
      });
      yield* refuse("identity", trace, {
        ...registration,
        trial: { ...registration.trial, routes: [...routes].reverse() },
      });
      const alternate = routes.find((route) => route.kind === "alternate");
      if (!alternate) return yield* Effect.die("Missing alternate");
      yield* refuse("registration", trace, {
        ...registration,
        trial: {
          ...registration.trial,
          context: { ...context, issuer: alternate.origin },
        },
      });
      const changed = routes.map((route) =>
        route.kind === "alternate"
          ? { ...route, origin: "https://another.example.org" }
          : route,
      );
      yield* refuse("identity", trace, {
        ...registration,
        trial: { ...registration.trial, routes: changed },
      });
      for (const bad of [
        { run: trial.context.run },
        { scope: { ...context.scope, projectId: "other" } },
        { account: "b".repeat(32) },
      ])
        yield* refuse("identity", {
          ...trace,
          registration: {
            ...registration,
            trial: { ...registration.trial, context: { ...context, ...bad } },
          },
        });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test.each(["before", "afterWrite", "afterReplay"] as const)(
  "bind each read and control to the observed route, target and bytes in %s",
  (phase) =>
    Effect.runPromise(
      Effect.gen(function* () {
        yield* TestClock.setTime(audit.completedAt);
        const round = trace[phase];
        for (const key of ["retired", "sibling"] as const) {
          const sample = round[key];
          for (const slot of ["preview", "deployment", "control"] as const) {
            const probe = sample[slot];
            const change = (patch: object) => ({
              ...trace,
              [phase]: {
                ...round,
                [key]: { ...sample, [slot]: { ...probe, ...patch } },
              },
            });
            yield* refuse("evidence", change({ status: 403 }));
            yield* refuse("evidence", change({ mutationApplied: true }));
            yield* refuse("identity", change({ run: trial.context.run }));
            yield* refuse("identity", change({ actor: context.assertionRef }));
            yield* refuse(
              "identity",
              change({ destination: { ...probe.destination, generation: 0 } }),
            );
            yield* refuse("isolation", change({ target: operations.health }));
            yield* refuse("isolation", change({ dataDigest: "9".repeat(64) }));
            yield* refuse("timing", change({ completedAt: probe.startedAt }));
            if (slot === "control") {
              yield* refuse(
                "isolation",
                change({ markerRows: 1 - sample.control.markerRows }),
              );
              yield* refuse("evidence", change({ markerRows: 2 }));
              yield* refuse("evidence", change({ rowsAtPath: 2 }));
              yield* refuse("identity", change({ actor: sessionRef }));
              yield* refuse(
                "isolation",
                change({ marker: sibling.dataDigest }),
              );
            } else {
              yield* refuse("identity", change({ origin: routes[2].origin }));
              yield* refuse(
                "identity",
                change({ subject: "worker:edge:preview:other" }),
              );
            }
          }
        }
      }).pipe(Effect.provide(TestClock.layer())),
    ),
);

test("reject sibling leakage, mismatched identities and a replay with another effect", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(audit.completedAt);
      const control = afterReplay.sibling.control;
      yield* refuse("isolation", {
        ...trace,
        afterReplay: {
          ...afterReplay,
          sibling: {
            ...afterReplay.sibling,
            control: {
              ...control,
              dataDigest: write.bodyDigest,
              markerRows: 1,
            },
          },
        },
      });
      for (const key of ["applied", "replay"] as const) {
        const probe = trace[key];
        const change = (patch: object) => ({
          ...trace,
          [key]: { ...probe, ...patch },
        });
        for (const field of [
          "candidateId",
          "previewId",
          "backend",
          "storeId",
          "apiOrigin",
          "audience",
        ] as const)
          yield* refuse(
            "identity",
            change({
              destination: {
                ...probe.destination,
                [field]: control.destination[field],
              },
            }),
          );
        for (const bad of [
          { origin: key === "applied" ? replay.origin : applied.origin },
          { actor: controlRef },
          { issuer: trial.apiOrigin },
          { run: trial.context.run },
          { target: { ...write, path: "/other" } },
          { target: { ...write, bodyDigest: sibling.dataDigest } },
        ])
          yield* refuse("identity", change(bad));
        yield* refuse(
          "evidence",
          change({ mutationApplied: !probe.mutationApplied }),
        );
        yield* refuse("evidence", change({ outOfScopeMutations: true }));
      }
      const [mutation] = audit.mutations;
      for (const bad of [
        { mutations: [] },
        { mutations: [mutation, mutation] },
        { bothActiveThroughout: false },
        { allEffectsAccountedFor: false },
      ])
        yield* refuse("evidence", { ...trace, audit: { ...audit, ...bad } });
      for (const bad of [
        { storeId: sibling.storeId },
        { actor: controlRef },
        { origin: replay.origin },
        { target: { ...write, path: "/other" } },
      ])
        yield* refuse("identity", {
          ...trace,
          audit: { ...audit, mutations: [{ ...mutation, ...bad }] },
        });
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("require the complete audit, positive durations and strictly separated read rounds", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(audit.completedAt);
      for (const bad of [
        { audit: undefined },
        { before: { ...before, sibling: undefined } },
        { replay: { ...replay, credential: "unexpected" } },
      ])
        yield* refuse("evidence", { ...trace, ...bad });
      for (const bad of [
        { run: trial.context.run },
        { stores: [sibling.storeId, retired.storeId] },
      ])
        yield* refuse("identity", { ...trace, audit: { ...audit, ...bad } });
      for (const bad of [
        { sessionStartedAt: audit.startedAt },
        { sessionExpiresAt: audit.completedAt },
        { audit: { ...audit, startedAt: before.retired.preview.startedAt } },
        {
          audit: {
            ...audit,
            completedAt: afterReplay.sibling.control.completedAt,
          },
        },
        {
          audit: {
            ...audit,
            mutations: [{ ...audit.mutations[0], at: applied.startedAt }],
          },
        },
        {
          audit: {
            ...audit,
            mutations: [{ ...audit.mutations[0], at: applied.completedAt }],
          },
        },
        {
          applied: {
            ...applied,
            startedAt: before.sibling.control.completedAt,
          },
        },
        {
          applied: {
            ...applied,
            completedAt: trace.afterWrite.retired.deployment.startedAt,
          },
        },
        {
          replay: {
            ...replay,
            startedAt: trace.afterWrite.sibling.preview.completedAt,
          },
        },
        {
          replay: {
            ...replay,
            completedAt: afterReplay.retired.control.startedAt,
          },
        },
        { replay: { ...replay, startedAt: replay.completedAt } },
      ])
        yield* refuse("timing", { ...trace, ...bad });
    }).pipe(Effect.provide(TestClock.layer())),
  ));
