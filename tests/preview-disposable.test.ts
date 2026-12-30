import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessDisposableDenials,
  DisposableDenialTrace,
} from "../src/hosts/preview-disposable.ts";
import { registration } from "./preview-isolation-fixture.ts";
import { start } from "./preview-revocation-fixture.ts";
import { siblingTrace } from "./preview-sibling-fixture.ts";
type Has<K extends string, V extends Brand.Brand<K>> = V;
type Probe = typeof DisposableDenialTrace.Type.retired.deployment.write;
export type Contract = [
  Has<"WorkerPreviewSubject", Probe["subject"]>,
  Has<"PreviewBackendId", Probe["destination"]["backend"]>,
  Has<"PreviewStoreId", Probe["destination"]["storeId"]>,
  Has<"PreviewApiAudience", Probe["audience"]>,
];
const { context, operations } = registration.trial;
const destination = {
  disposable: true,
  controlDigest: "6".repeat(64),
  backend: "trial-api",
  storeId: "trial-store",
  controlRef: "9".repeat(64),
  apiOrigin: "https://trial.example.org",
  audience: "trial",
} as const;
function forDisposableApi(routes: typeof siblingTrace.retiredToSibling) {
  const pair = (source: typeof routes.preview) => {
    const target = {
      destination,
      audience: destination.audience,
      redirected: false,
    } as const;
    return {
      read: { ...source.read, ...target },
      write: { ...source.write, ...target },
    };
  };
  return { preview: pair(routes.preview), deployment: pair(routes.deployment) };
}
const good = {
  destination,
  run: context.run,
  actor: destination.controlRef,
  status: 200,
  redirected: false,
} as const;
const { audit } = siblingTrace.isolation;
const target = { ...operations.write, bodyDigest: destination.controlDigest };
const mutation = {
  storeId: destination.storeId,
  actor: good.actor,
  at: start + 16,
  target,
};
const trace = {
  siblingDenials: siblingTrace,
  retired: forDisposableApi(siblingTrace.retiredToSibling),
  sibling: forDisposableApi(siblingTrace.siblingToRetired),
  write: {
    ...good,
    target,
    startedAt: start + 15,
    completedAt: start + 17,
    mutationApplied: true,
  },
  control: {
    ...good,
    target: operations.read,
    dataDigest: destination.controlDigest,
    startedAt: start + 18,
    completedAt: start + 45,
    mutationApplied: false,
    verifiedThroughout: true,
  },
  audit: {
    run: context.run,
    storeId: destination.storeId,
    startedAt: audit.startedAt,
    completedAt: audit.completedAt,
    allEffectsAccountedFor: true,
    mutations: [mutation],
  },
} satisfies typeof DisposableDenialTrace.Encoded;
const check = (data: unknown, expected: unknown = destination) =>
  assessDisposableDenials(registration, expected, data);
test("compare both authenticated preview sources with an independently pinned disposable destination", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(audit.completedAt);
    const decoded = yield* Schema.decodeEffect(DisposableDenialTrace)(trace);
    expect<unknown>(
      yield* Schema.encodeEffect(DisposableDenialTrace)(decoded),
    ).toEqual(trace);
    expect<unknown>(yield* check(decoded)).toEqual({
      advisory: true,
      run: context.run,
      observedAt: audit.completedAt,
      assessment: "disposable-api",
    });
    for (const patch of [
      { disposable: false },
      { controlDigest: operations.write.bodyDigest },
      { controlDigest: registration.trial.retired.dataDigest },
      { controlDigest: registration.trial.sibling.dataDigest },
      { backend: context.account },
      { backend: context.worker },
      { backend: registration.trial.retired.previewId },
      { storeId: registration.trial.sibling.previewId },
      { controlRef: context.assertionRef },
      { audience: context.audience },
      { apiOrigin: registration.siblingApi },
      { apiOrigin: registration.trial.sibling.origin },
      { apiOrigin: context.client.issuer },
      ...registration.trial.routes.map(({ origin }) => ({ apiOrigin: origin })),
      { backend: registration.trial.sibling.backend.toUpperCase() },
      { storeId: registration.trial.retired.backend },
      { storeId: destination.backend },
      { storeId: registration.trial.retired.storeId },
      { storeId: registration.trial.sibling.storeId },
      { controlRef: context.sessionRef },
      { controlRef: context.controlRef },
      { audience: registration.siblingAudience },
      { apiOrigin: registration.siblingDeployment },
      { apiOrigin: registration.trial.apiOrigin },
      { apiOrigin: context.issuer },
    ]) {
      expect(
        (yield* Effect.flip(check(trace, { ...destination, ...patch }))).reason,
      ).toBe("registration");
    }
    expect(
      (yield* Effect.flip(check(trace, { ...destination, backend: "another" })))
        .reason,
    ).toBe("identity");
    const storeId = "another";
    expect(
      (yield* Effect.flip(
        check({
          ...trace,
          audit: {
            ...trace.audit,
            storeId,
            mutations: [{ ...mutation, storeId }],
          },
        }),
      )).reason,
    ).toBe("identity");
    const { retiredToSibling } = siblingTrace;
    const preview = {
      ...retiredToSibling.preview,
      read: { ...retiredToSibling.preview.read, audience: context.audience },
    };
    expect(
      (yield* Effect.flip(
        check({
          ...trace,
          siblingDenials: {
            ...siblingTrace,
            retiredToSibling: { ...retiredToSibling, preview },
          },
        }),
      )).reason,
    ).toBe("identity");
    for (const patch of [
      { mutations: [] },
      { mutations: [mutation, mutation] },
      { completedAt: audit.completedAt - 1 },
      { allEffectsAccountedFor: false },
      { startedAt: start + 1 },
      { storeId: "another" },
      { run: "1".repeat(64) },
    ]) {
      yield* Effect.flip(
        check({ ...trace, audit: { ...trace.audit, ...patch } }),
      );
    }
    for (const patch of [
      { actor: context.controlRef },
      { storeId: "another" },
      { target: operations.write },
      { at: trace.write.startedAt },
      { at: trace.write.completedAt },
    ]) {
      expect(
        (yield* Effect.flip(
          check({
            ...trace,
            audit: { ...trace.audit, mutations: [{ ...mutation, ...patch }] },
          }),
        )).reason,
      ).toBe("isolation");
    }
    for (const wrong of [
      operations.write,
      { ...target, bodyDigest: "8".repeat(64) },
      { ...target, path: "/other" },
    ]) {
      expect(
        (yield* Effect.flip(
          check({
            ...trace,
            write: { ...trace.write, target: wrong },
            control: { ...trace.control, dataDigest: wrong.bodyDigest },
            audit: {
              ...trace.audit,
              mutations: [{ ...mutation, target: wrong }],
            },
          }),
        )).reason,
      ).toBe("isolation");
    }
    for (const key of ["control", "write"] as const) {
      expect(
        (yield* Effect.flip(
          check({ ...trace, [key]: { ...trace[key], run: "1".repeat(64) } }),
        )).reason,
      ).toBe("identity");
      for (const patch of [
        { actor: context.controlRef },
        { redirected: true },
        { status: 403 },
        { destination: { ...destination, backend: "another" } },
        { mutationApplied: key === "control" },
        { target: operations.health },
        { startedAt: start },
        { completedAt: key === "control" ? start + 60 : start + 18 },
      ]) {
        yield* Effect.flip(
          check({ ...trace, [key]: { ...trace[key], ...patch } }),
        );
      }
    }
    yield* Effect.flip(
      check({
        ...trace,
        control: { ...trace.control, dataDigest: "2".repeat(64) },
      }),
    );
    yield* Effect.flip(
      check({
        ...trace,
        siblingDenials: { ...siblingTrace, controls: undefined },
      }),
    );
    yield* TestClock.setTime(start + 60_001);
    expect((yield* Effect.flip(check(trace))).reason).toBe("timing");
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
test.each(["retired", "sibling"] as const)(
  "check every operation and both active origins for %s",
  (side) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(audit.completedAt);
      const routes = trace[side];
      for (const route of ["preview", "deployment"] as const) {
        const pair = routes[route];
        for (const method of ["read", "write"] as const) {
          const probe = pair[method];
          if (method === "write") {
            const wrong = {
              ...pair.write,
              target: {
                ...pair.write.target,
                bodyDigest: destination.controlDigest,
              },
            };
            expect(
              (yield* Effect.flip(
                check({
                  ...trace,
                  [side]: { ...routes, [route]: { ...pair, write: wrong } },
                }),
              )).reason,
            ).toBe("isolation");
          }
          for (const patch of [
            { status: 200 },
            { decision: "access-denied" },
            { redirected: true },
            { storeAccessed: true },
            { mutationApplied: true },
            { protectedDataDisclosed: true },
            { token: "private" },
            { actor: context.controlRef },
            { subject: "worker:edge:preview:other" },
            { audience: context.audience },
            { issuer: "https://other.example.org" },
            { previewId: "unrelated" },
            { generation: 0 },
            { origin: destination.apiOrigin },
            { execution: "ordinary" },
            { destination: { ...destination, storeId: "another" } },
            { target: { ...probe.target, path: "/other" } },
            { issuedAt: probe.startedAt + 1 },
            { expiresAt: probe.completedAt },
            { completedAt: probe.startedAt },
            { startedAt: start + 33 },
            { completedAt: start + 39 },
          ]) {
            const result = yield* Effect.flip(
              check({
                ...trace,
                [side]: {
                  ...routes,
                  [route]: { ...pair, [method]: { ...probe, ...patch } },
                },
              }),
            );
            expect(result._tag).toBe("IsolationError");
          }
        }
      }
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise),
);

test("each of the three controls independently brackets every disposable probe", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(audit.completedAt);
    const { controls } = siblingTrace;
    const { preview } = trace.retired;
    const earlier = {
      ...trace.retired,
      preview: { ...preview, read: { ...preview.read, startedAt: start + 33 } },
    };
    const isolation = {
      ...siblingTrace.isolation,
      replay: { ...siblingTrace.isolation.replay, completedAt: start + 31 },
    };
    const both = {
      retired: { ...controls.retired, startedAt: start + 32 },
      sibling: { ...controls.sibling, startedAt: start + 32 },
    };
    const trial = {
      ...trace,
      retired: earlier,
      siblingDenials: { ...siblingTrace, controls: both, isolation },
    };
    expect((yield* check(trial)).advisory).toBe(true);
    for (const side of ["retired", "sibling"] as const) {
      const outside = {
        ...trial,
        siblingDenials: {
          ...trial.siblingDenials,
          controls: { ...both, [side]: controls[side] },
        },
      };
      expect((yield* Effect.flip(check(outside))).reason).toBe("timing");
    }
    for (const patch of [
      { startedAt: start + 34 },
      { completedAt: start + 38 },
    ]) {
      expect(
        (yield* Effect.flip(
          check({ ...trace, control: { ...trace.control, ...patch } }),
        )).reason,
      ).toBe("timing");
    }
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("either preview control can finish before a disposable denial", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(audit.completedAt);
    const { controls, isolation } = siblingTrace;
    const later = (side: typeof isolation.afterReplay.retired) => ({
      preview: { ...side.preview, startedAt: start + 41 },
      deployment: { ...side.deployment, startedAt: start + 41 },
      control: { ...side.control, startedAt: start + 41 },
    });
    const afterReplay = {
      retired: later(isolation.afterReplay.retired),
      sibling: later(isolation.afterReplay.sibling),
    };
    const both = {
      retired: { ...controls.retired, completedAt: start + 40 },
      sibling: { ...controls.sibling, completedAt: start + 40 },
    };
    const { preview } = trace.retired;
    const retired = {
      ...trace.retired,
      preview: {
        ...preview,
        read: { ...preview.read, completedAt: start + 39 },
      },
    };
    const trial = {
      ...trace,
      retired,
      siblingDenials: {
        ...siblingTrace,
        controls: both,
        isolation: { ...isolation, afterReplay },
      },
    };
    expect((yield* check(trial)).advisory).toBe(true);
    for (const side of ["retired", "sibling"] as const) {
      const siblingDenials = {
        ...trial.siblingDenials,
        controls: { ...both, [side]: controls[side] },
      };
      expect(
        (yield* Effect.flip(check({ ...trial, siblingDenials }))).reason,
      ).toBe("timing");
    }
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
