import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  DirectApiTrace,
  assessDirectApiDenials,
} from "../src/hosts/preview-direct-api.ts";
import type { IsolationError } from "../src/hosts/preview-isolation.ts";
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
      const failed = (patch: unknown, reason: IsolationError["reason"]) =>
        Effect.flip(assess({ ...trace, [key]: patch })).pipe(
          Effect.tap((error) =>
            Effect.sync(() => expect(error.reason).toBe(reason)),
          ),
        );
      for (const role of ["anonymousApi", "clientApi"] as const) {
        const pair = side[role];
        const wrongPath = { ...operations.write, path: "/other" };
        yield* failed(
          {
            ...side,
            [role]: { ...pair, write: { ...pair.write, target: wrongPath } },
          },
          "isolation",
        );
        for (const method of ["read", "write"] as const) {
          const probe = pair[method];
          for (const [reason, patch] of [
            ["evidence", { status: 200 }],
            ["evidence", { decision: "grant-revoked" }],
            ["evidence", { redirected: true }],
            ["evidence", { storeAccessed: true }],
            ["evidence", { mutationApplied: true }],
            ["evidence", { protectedDataDisclosed: true }],
            ["evidence", { token: "private" }],
            [
              role === "clientApi" ? "identity" : "evidence",
              {
                actor:
                  role === "clientApi"
                    ? context.controlRef
                    : context.sessionRef,
              },
            ],
            ["identity", { run: "0".repeat(64) }],
            ["identity", { backend: other.health.backend }],
            ["identity", { apiOrigin: other.health.apiOrigin }],
            [
              "isolation",
              {
                target:
                  method === "read"
                    ? operations.health
                    : { ...operations.write, bodyDigest: "8".repeat(64) },
              },
            ],
            ["timing", { startedAt: side.health.startedAt }],
            ["timing", { completedAt: other.health.completedAt }],
            ["timing", { completedAt: probe.startedAt }],
          ] as const) {
            yield* failed(
              {
                ...side,
                [role]: { ...pair, [method]: { ...probe, ...patch } },
              },
              reason,
            );
          }
          yield* failed(
            { ...side, [role]: { ...pair, [method]: undefined } },
            "evidence",
          );
        }
      }
      // Each control must also cover the opposite API's probes.
      const opposite = key === "retired" ? "sibling" : "retired";
      for (const edge of [
        { startedAt: start - 7 },
        { completedAt: start - 2 },
      ]) {
        const crossed = {
          ...other,
          anonymousApi: {
            ...other.anonymousApi,
            read: { ...other.anonymousApi.read, ...edge },
          },
        };
        const short = { ...side, health: { ...side.health, ...edge } };
        expect(
          (yield* Effect.flip(
            assess({ ...trace, [opposite]: crossed, [key]: short }),
          )).reason,
        ).toBe("timing");
      }
      const { before } = isolation;
      for (const field of ["control", "preview", "deployment"] as const) {
        const earlier = {
          ...before[key][field],
          startedAt: side.health.completedAt,
        };
        const shifted = {
          ...before,
          [key]: { ...before[key], [field]: earlier },
        };
        expect(
          (yield* Effect.flip(
            assess({ ...trace, isolation: { ...isolation, before: shifted } }),
          )).reason,
        ).toBe("timing");
      }
      for (const [reason, patch] of [
        ["identity", { actor: context.sessionRef }],
        ["evidence", { verifiedThroughout: false }],
        ["evidence", { redirected: true }],
        ["evidence", { status: 503 }],
        ["evidence", { mutationApplied: true }],
        ["evidence", { token: "private" }],
        ["identity", { apiOrigin: other.health.apiOrigin }],
        ["identity", { backend: other.health.backend }],
        ["identity", { target: operations.read }],
        ["identity", { run: "0".repeat(64) }],
        ["timing", { startedAt: start - 10 }],
        ["timing", { completedAt: start + 1 }],
      ] as const) {
        yield* failed(
          { ...side, health: { ...side.health, ...patch } },
          reason,
        );
      }
    }
    const missing = yield* Effect.flip(
      assess({
        ...trace,
        isolation: {
          ...isolation,
          audit: { ...isolation.audit, mutations: [] },
        },
      }),
    );
    expect(missing.reason).toBe("evidence");
    yield* TestClock.setTime(start + 60000);
    expect((yield* Effect.flip(assess(trace))).reason).toBe("timing");
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
