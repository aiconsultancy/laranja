import { expect, test } from "bun:test";

import { Array, Effect, Schema, type Brand } from "effect";
import { TestClock } from "effect/testing";

import {
  AnonymousPreviewTrace,
  assessAnonymousPreviews,
} from "../src/hosts/preview-anonymous.ts";
import type { RevocationTrial } from "../src/hosts/preview-revocation.ts";
import { observe, registration } from "./preview-isolation-fixture.ts";
import { start } from "./preview-revocation-fixture.ts";

type Routes = typeof RevocationTrial.Encoded.routes;
type Write = (typeof AnonymousPreviewTrace.Type.sibling)[number]["write"];
type Has<K extends string, V extends Brand.Brand<K>> = V;
export type Contract = [
  Has<"WorkerPreviewId", Write["route"]["previewId"]>,
  Has<"RevocationWriteDigest", Write["target"]["bodyDigest"]>,
  Has<"RevocationTrialId", Write["run"]>,
];

const { routes, sibling, context, operations } = registration.trial;
const { previewId, backend, generation } = sibling;
const current = { previewId, backend, generation };
const inventory = [
  { ...current, kind: "preview", origin: sibling.origin },
  { ...current, kind: "deployment", origin: registration.siblingDeployment },
  {
    ...current,
    kind: "deployment",
    generation: 0,
    origin: "https://v0-b.example.org",
  },
  { ...current, kind: "alternate", origin: "https://alt-b.example.org" },
] as const satisfies Routes;
const denied = (list: Routes) =>
  Array.map(list, (route) => {
    const result = {
      route,
      run: context.run,
      actor: null,
      decision: "access-denied",
      status: 403,
      storeAccessed: false,
      redirected: false,
      protectedDataDisclosed: false,
      mutationApplied: false,
      startedAt: start - 3,
      completedAt: start - 1,
    } as const;
    return {
      read: { ...result, target: operations.read },
      write: { ...result, target: operations.write },
    };
  });
const sample = observe();
const trace = {
  isolation: { ...sample, audit: { ...sample.audit, startedAt: start - 5 } },
  retired: denied(routes),
  sibling: denied(inventory),
};
const assess = (input: unknown, list: unknown = inventory) =>
  assessAnonymousPreviews(registration, list, input);

test("compare anonymous GET and PUT denials on both complete URL histories before the seed reads", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start + 60);
    const decoded = yield* Schema.decodeUnknownEffect(AnonymousPreviewTrace)(
      trace,
    );
    expect<unknown>(
      yield* Schema.encodeEffect(AnonymousPreviewTrace)(decoded),
    ).toEqual(trace);
    expect<unknown>(yield* assess(decoded)).toEqual({
      advisory: true,
      run: context.run,
      observedAt: start + 60,
    });
    for (const side of ["retired", "sibling"] as const) {
      const responses = trace[side];
      for (const invalid of [
        responses.slice(1),
        [...responses].reverse(),
        [...responses, responses[0]],
      ]) {
        expect(
          (yield* Effect.flip(assess({ ...trace, [side]: invalid }))).reason,
        ).toBe("identity");
      }
      for (const [index, pair] of responses.entries()) {
        for (const method of ["read", "write"] as const) {
          for (const patch of [
            { status: 200 },
            { actor: context.sessionRef },
            { mutationApplied: true },
            { storeAccessed: true },
            { protectedDataDisclosed: true },
            { redirected: true },
            { unknown: true },
            { route: { ...pair[method].route, backend: "unrelated" } },
            { run: "0".repeat(64) },
            {
              target:
                method === "read"
                  ? operations.health
                  : { ...operations.write, bodyDigest: "8".repeat(64) },
            },
            { startedAt: start - 5 },
            { completedAt: start + 1 },
            { startedAt: start - 1 },
          ]) {
            const changed = responses.map((entry, i) =>
              i === index
                ? { ...entry, [method]: { ...pair[method], ...patch } }
                : entry,
            );
            expect(
              (yield* Effect.flip(assess({ ...trace, [side]: changed })))
                .reason,
            ).toBe(
              "route" in patch || "run" in patch
                ? "identity"
                : "target" in patch
                  ? "isolation"
                  : "startedAt" in patch || "completedAt" in patch
                    ? "timing"
                    : "evidence",
            );
          }
        }
      }
    }
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test("require independent history, distinct origins and positive controls", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(start + 60);
    for (const invalid of [
      inventory.slice(0, 3),
      [
        ...inventory,
        { ...inventory[1], origin: "https://duplicate.example.org" },
      ],
      inventory.map((route, i) =>
        i === 1 ? { ...route, origin: "https://wrong.example.org" } : route,
      ),
      inventory.filter((route) => route.generation !== 0),
      ...[
        routes[2].origin,
        context.issuer,
        context.client.issuer,
        registration.siblingApi,
        registration.trial.apiOrigin,
      ].map((origin) => [
        ...inventory.slice(0, 3),
        { ...inventory[3], origin },
      ]),
    ]) {
      expect((yield* Effect.flip(assess(trace, invalid))).reason).toBe(
        "registration",
      );
    }
    const { before } = sample;
    for (const side of ["retired", "sibling"] as const) {
      for (const key of ["preview", "deployment", "control"] as const) {
        const earlier = { ...before[side][key], startedAt: start - 2 };
        const changed = {
          ...before,
          [side]: { ...before[side], [key]: earlier },
        };
        const isolation = { ...trace.isolation, before: changed };
        expect(
          (yield* Effect.flip(assess({ ...trace, isolation }))).reason,
        ).toBe("timing");
      }
    }
    const bad = { ...before.sibling.control, markerRows: 1 };
    expect(
      (yield* Effect.flip(
        assess({
          ...trace,
          isolation: {
            ...trace.isolation,
            before: { ...before, sibling: { ...before.sibling, control: bad } },
          },
        }),
      )).reason,
    ).toBe("isolation");
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
