import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  IsolationTrace,
  type IsolationError,
} from "../src/hosts/preview-isolation.ts";
import {
  assessSiblingDenials,
  SiblingDenialTrace,
} from "../src/hosts/preview-sibling.ts";
import { observe, registration } from "./preview-isolation-fixture.ts";
import { start } from "./preview-revocation-fixture.ts";

type Has<K extends string, V extends Brand.Brand<K>> = V;
type Denial = typeof SiblingDenialTrace.Type.retiredToSibling.preview.write;
export type Contract = [
  Has<"WorkerPreviewSubject", Denial["subject"]>,
  Has<"WorkerPreviewId", Denial["previewId"]>,
  Has<"PreviewApiAudience", Denial["audience"]>,
  Has<"PreviewStoreId", Denial["destination"]["storeId"]>,
  Has<"RevocationWriteDigest", Denial["target"]["bodyDigest"]>,
  Has<"RevocationTrialTime", Denial["expiresAt"]>,
];

const isolation = Schema.decodeUnknownSync(IsolationTrace)(observe());
const { retired, sibling } = isolation.afterReplay;
const { operations, context } = registration.trial;
const control = (side: typeof retired) =>
  ({
    ...side.control,
    verifiedThroughout: true,
    startedAt: start + 33,
    completedAt: start + 39,
  }) as const;

function denials(source: typeof retired, other: typeof retired) {
  const pair = (route: typeof source.preview) => {
    const { candidateId, generation, previewId } = route.destination;
    const { destination } = other.control;
    const sample = {
      run: route.run,
      actor: route.actor,
      origin: route.origin,
      issuer: route.issuer,
      subject: route.subject,
      candidateId,
      generation,
      previewId,
      execution: "preview",
      audience: destination.audience,
      destination,
      issuedAt: start + 30,
      expiresAt: start + 60,
      startedAt: start + 34,
      completedAt: start + 38,
      decision: "subject-denied",
      status: 403,
      storeAccessed: false,
      protectedDataDisclosed: false,
      mutationApplied: false,
    } as const;
    return {
      read: { ...sample, target: operations.read },
      write: { ...sample, target: operations.write },
    };
  };
  return { preview: pair(source.preview), deployment: pair(source.deployment) };
}

const trace = {
  isolation,
  retiredToSibling: denials(retired, sibling),
  siblingToRetired: denials(sibling, retired),
  controls: { retired: control(retired), sibling: control(sibling) },
} satisfies typeof SiblingDenialTrace.Encoded;

const refuse = Effect.fnUntraced(function* (
  reason: IsolationError["reason"],
  evidence: unknown,
  source: unknown = registration,
) {
  const error = yield* Effect.flip(assessSiblingDenials(source, evidence));
  expect(error.reason).toBe(reason);
});

test("both current URLs report GET and PUT denied at the other API with its correct audience", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(isolation.audit.completedAt);
    const decoded = yield* Schema.decodeEffect(SiblingDenialTrace)(trace);
    const encoded = yield* Schema.encodeEffect(SiblingDenialTrace)(decoded);
    expect(encoded).toEqual(trace);
    expect(yield* assessSiblingDenials(registration, encoded)).toEqual({
      advisory: true,
      run: isolation.audit.run,
      observedAt: isolation.audit.completedAt,
    });
    yield* TestClock.setTime(start + 60_001);
    yield* refuse("timing", trace);
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));

test.each(["retiredToSibling", "siblingToRetired"] as const)(
  "require all four authenticated denials from %s",
  (direction) =>
    Effect.gen(function* () {
      yield* TestClock.setTime(isolation.audit.completedAt);
      const probes = trace[direction];
      const sameSide = direction === "retiredToSibling" ? retired : sibling;
      const other = direction === "retiredToSibling" ? sibling : retired;
      for (const route of ["preview", "deployment"] as const) {
        const pair = probes[route];
        const opposite =
          route === "preview" ? probes.deployment : probes.preview;
        for (const method of ["read", "write"] as const) {
          const probe = pair[method];
          const change = (patch?: object) => ({
            ...trace,
            [direction]: {
              ...probes,
              [route]: { ...pair, [method]: patch && { ...probe, ...patch } },
            },
          });
          yield* refuse("evidence", change());
          for (const patch of [
            { execution: "production" },
            { status: 200 },
            { status: 401 },
            { status: 503 },
            { decision: "access-denied" },
            { storeAccessed: true },
            { mutationApplied: true },
            { protectedDataDisclosed: true },
            { target: method === "write" ? operations.read : operations.write },
            { credential: "unexpected" },
          ])
            yield* refuse("evidence", change(patch));
          for (const patch of [
            { run: "f".repeat(64) },
            { actor: context.controlRef },
            { issuer: registration.siblingApi },
            { subject: other.preview.subject },
            { previewId: other.preview.destination.previewId },
            { candidateId: other.preview.destination.candidateId },
            { generation: probe.generation + 1 },
            { origin: opposite[method].origin },
            { origin: registration.trial.routes[2].origin },
            { audience: sameSide.control.destination.audience },
            { destination: sameSide.control.destination },
          ])
            yield* refuse("identity", change(patch));
          for (const field of [
            "candidateId",
            "generation",
            "previewId",
            "apiOrigin",
            "backend",
            "audience",
            "storeId",
          ] as const)
            yield* refuse(
              "identity",
              change({
                destination: {
                  ...probe.destination,
                  [field]: sameSide.control.destination[field],
                },
              }),
            );
          for (const patch of [
            { issuedAt: probe.startedAt + 1 },
            { expiresAt: probe.completedAt },
            { completedAt: probe.startedAt },
            { startedAt: trace.controls.retired.startedAt },
            { completedAt: trace.controls.sibling.completedAt },
          ])
            yield* refuse("timing", change(patch));
          yield* refuse(
            "isolation",
            change({ target: { ...probe.target, path: "/other" } }),
          );
          if (method === "write")
            yield* refuse(
              "isolation",
              change({
                target: { ...operations.write, bodyDigest: "9".repeat(64) },
              }),
            );
        }
      }
    }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise),
);

test("require both continuous service controls and unchanged audited data", () =>
  Effect.gen(function* () {
    yield* TestClock.setTime(isolation.audit.completedAt);
    for (const side of ["retired", "sibling"] as const) {
      const current = trace.controls[side];
      const change = (patch: object) => ({
        ...trace,
        controls: { ...trace.controls, [side]: { ...current, ...patch } },
      });
      for (const patch of [
        { status: 403 },
        { mutationApplied: true },
        { verifiedThroughout: false },
      ])
        yield* refuse("evidence", change(patch));
      for (const patch of [
        { actor: context.sessionRef },
        { markerRows: 1 - current.markerRows },
        { dataDigest: "9".repeat(64) },
        { target: operations.health },
        { destination: { ...current.destination, backend: "other" } },
      ])
        yield* refuse("isolation", change(patch));
      for (const patch of [
        { startedAt: isolation.replay.completedAt },
        { startedAt: start + 35 },
        { completedAt: start + 37 },
        { completedAt: retired.preview.startedAt },
      ])
        yield* refuse("timing", change(patch));
    }
    yield* refuse("evidence", {
      ...trace,
      controls: { retired: trace.controls.retired },
    });
    yield* refuse("evidence", { ...trace, isolation: undefined });
    const { audit } = isolation;
    const change = (patch: object) => ({
      ...trace,
      isolation: { ...isolation, ...patch },
    });
    yield* refuse(
      "evidence",
      change({
        audit: {
          ...audit,
          mutations: [...audit.mutations, audit.mutations[0]],
        },
      }),
    );
    yield* refuse(
      "evidence",
      change({ audit: { ...audit, allEffectsAccountedFor: false } }),
    );
    yield* refuse(
      "isolation",
      change({
        afterReplay: {
          retired,
          sibling: {
            ...sibling,
            control: { ...sibling.control, markerRows: 1 },
          },
        },
      }),
    );
    yield* refuse("identity", trace, {
      ...registration,
      siblingAudience: "other",
    });
    yield* refuse("registration", trace, {
      ...registration,
      siblingAudience: context.audience,
    });
  }).pipe(Effect.provide(TestClock.layer()), Effect.runPromise));
