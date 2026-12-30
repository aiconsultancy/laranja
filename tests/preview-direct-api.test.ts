import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  DirectApiTrace,
  assessDirectApiDenials,
} from "../src/hosts/preview-direct-api.ts";
import { observe, registration } from "./preview-isolation-fixture.ts";
import { start } from "./preview-revocation-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Probe = typeof DirectApiTrace.Type.retired.clientApi.write;
export type Contract = [
  Has<"RevocationWriteDigest", Probe["target"]["bodyDigest"]>,
  Has<"RevocationTrialId", Probe["run"]>,
  Has<"RevocationTrialTime", Probe["completedAt"]>,
];
const { context, operations } = registration.trial;
const sample = observe();
const isolation = {
  ...sample,
  audit: { ...sample.audit, startedAt: start - 10 },
};
function direct({ control }: typeof sample.before.retired) {
  const { backend, apiOrigin } = control.destination;
  const shared = {
    run: context.run,
    backend,
    apiOrigin,
    mutationApplied: false,
    redirected: false,
  } as const;
  const denied = (actor: string | null) => {
    const probe = {
      ...shared,
      actor,
      decision: "access-denied",
      startedAt: start - 6,
      completedAt: start - 3,
      status: 403,
      storeAccessed: false,
      protectedDataDisclosed: false,
    } as const;
    return {
      read: { ...probe, target: operations.read },
      write: { ...probe, target: operations.write },
    };
  };
  return {
    health: {
      ...shared,
      actor: context.controlRef,
      startedAt: start - 8,
      completedAt: start - 1,
      target: operations.health,
      status: 200,
      verifiedThroughout: true,
    },
    anonymousApi: denied(null),
    clientApi: denied(context.sessionRef),
  };
}
const trace = {
  isolation,
  retired: direct(sample.before.retired),
  sibling: direct(sample.before.sibling),
};
const assess = (input: unknown) => assessDirectApiDenials(registration, input);
test("both direct APIs refuse anonymous and client GET and PUT under healthy controls", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start + 60);
    const decoded = yield* Schema.decodeUnknownEffect(DirectApiTrace)(trace);
    expect<unknown>(
      yield* Schema.encodeEffect(DirectApiTrace)(decoded),
    ).toEqual(trace);
    expect<unknown>(yield* assess(decoded)).toEqual({
      advisory: true,
      run: context.run,
      observedAt: start + 60,
    });
    for (const key of ["retired", "sibling"] as const) {
      const side = trace[key],
        other = key === "retired" ? trace.sibling : trace.retired;
      const failed = (patch: unknown) =>
        Effect.flip(assess({ ...trace, [key]: patch })).pipe(
          Effect.tap((error) =>
            Effect.sync(() => expect(error._tag).toBe("IsolationError")),
          ),
        );
      for (const role of ["anonymousApi", "clientApi"] as const) {
        const pair = side[role];
        for (const method of ["read", "write"] as const) {
          const probe = pair[method];
          for (const patch of [
            { status: 200 },
            { decision: "grant-revoked" },
            { redirected: true },
            { storeAccessed: true },
            { mutationApplied: true },
            { protectedDataDisclosed: true },
            { token: "private" },
            {
              actor:
                role === "clientApi" ? context.controlRef : context.sessionRef,
            },
            { run: "0".repeat(64) },
            { backend: other.health.backend },
            { apiOrigin: other.health.apiOrigin },
            {
              target:
                method === "read"
                  ? operations.health
                  : { ...operations.write, bodyDigest: "8".repeat(64) },
            },
            { startedAt: side.health.startedAt },
            { completedAt: other.health.completedAt },
            { completedAt: probe.startedAt },
          ]) {
            yield* failed({
              ...side,
              [role]: { ...pair, [method]: { ...probe, ...patch } },
            });
          }
          yield* failed({ ...side, [role]: { ...pair, [method]: undefined } });
        }
      }
      // Each control must also cover the opposite API's probes.
      const crossed = {
        ...other,
        anonymousApi: {
          ...other.anonymousApi,
          read: { ...other.anonymousApi.read, startedAt: start - 7 },
        },
      };
      const opposite = key === "retired" ? "sibling" : "retired";
      expect(
        (yield* Effect.flip(
          assess({
            ...trace,
            [opposite]: crossed,
            [key]: {
              ...side,
              health: { ...side.health, startedAt: start - 7 },
            },
          }),
        )).reason,
      ).toBe("timing");
      for (const patch of [
        { actor: context.sessionRef },
        { verifiedThroughout: false },
        { redirected: true },
        { status: 503 },
        { apiOrigin: other.health.apiOrigin },
        { backend: other.health.backend },
        { target: operations.read },
        { run: "0".repeat(64) },
        { startedAt: start - 10 },
        { completedAt: start + 1 },
      ]) {
        yield* failed({ ...side, health: { ...side.health, ...patch } });
      }
    }
    yield* Effect.flip(
      assess({
        ...trace,
        isolation: {
          ...isolation,
          audit: { ...isolation.audit, mutations: [] },
        },
      }),
    );
    yield* TestClock.setTime(start + 60000);
    expect((yield* Effect.flip(assess(trace))).reason).toBe("timing");
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
