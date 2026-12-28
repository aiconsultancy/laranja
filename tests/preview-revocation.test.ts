import { expect, test } from "bun:test";

import { Array, type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessPreviewRevocation,
  RevocationTrace,
  RevocationTrial,
  type RevocationError,
} from "../src/hosts/preview-revocation.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Trial = typeof RevocationTrial.Type;
type Trace = typeof RevocationTrace.Type;
export type Contract = [
  Has<"CandidateId", Trial["retired"]["candidateId"]>,
  Has<"CandidateGeneration", Trial["retired"]["generation"]>,
  Has<"WorkerPreviewId", Trial["retired"]["previewId"]>,
  Has<"PreviewBackendId", Trial["retired"]["backend"]>,
  Has<"PreviewDataDigest", Trial["sibling"]["dataDigest"]>,
  Has<"RevocationTrialId", Trial["context"]["run"]>,
  Has<"PreviewWorkerId", Trial["context"]["worker"]>,
  Has<"PreviewTokenIssuer", Trial["context"]["issuer"]>,
  Has<"PreviewApiAudience", Trial["context"]["audience"]>,
  Has<"WorkerPreviewSubject", Trace["original"]["subject"]>,
  Has<"RevocationTrialTime", Trace["surviving"]["completedAt"]>,
  Has<"RevocationActorRef", Trial["context"]["assertionRef"]>,
  Has<"RevocationProbePath", Trial["operations"]["read"]["path"]>,
  Has<"RevocationWriteDigest", Trial["operations"]["write"]["bodyDigest"]>,
];

const start = 1_700_000_000_000;
const context = {
  run: "f".repeat(64),
  sessionRef: "3".repeat(64),
  assertionRef: "4".repeat(64),
  controlRef: "5".repeat(64),
  scope: { organizationId: "example", projectId: "orders" },
  account: "a".repeat(32),
  changeId: "CH-24",
  worker: "edge",
  issuer: "https://preview-issuer.example.org",
  audience: "api-a",
  client: {
    issuer: "https://test.cloudflareaccess.com",
    principal: "user:tester",
  },
  control: "service:check.access",
};
const retired = {
  candidateId: "a",
  generation: 2,
  previewId: "first",
  backend: "api-first",
  origin: "https://a.example.org",
  dataDigest: "1".repeat(64),
};
const sibling = {
  candidateId: "b",
  generation: 1,
  previewId: "second",
  backend: "api-second",
  origin: "https://b.example.org",
  dataDigest: "2".repeat(64),
};
const resource = "/records/test-a";
const operations = {
  read: { method: "GET", path: resource },
  write: { method: "PUT", path: resource, bodyDigest: "7".repeat(64) },
  health: { method: "GET", path: "/ready" },
} as const;
const binding = { previewId: retired.previewId, backend: retired.backend };
const routes = [
  { ...binding, origin: retired.origin, generation: 2, kind: "preview" },
  {
    ...binding,
    origin: "https://v2-a.example.org",
    generation: 2,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://v1-a.example.org",
    generation: 1,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://v0-a.example.org",
    generation: 0,
    kind: "deployment",
  },
  {
    ...binding,
    origin: "https://alt-a.example.org",
    generation: 2,
    kind: "alternate",
  },
] as const;
const trial = {
  operations,
  context,
  retired,
  sibling,
  routes,
} satisfies typeof RevocationTrial.Encoded;
const { run, sessionRef, assertionRef, controlRef } = context;
const original = {
  previewId: retired.previewId,
  backend: retired.backend,
  subject: "worker:edge:preview:first",
  actor: assertionRef,
  issuer: context.issuer,
  audience: context.audience,
  issuedAt: start - 1000,
  expiresAt: start + 30000,
};
const pair = <T>(probe: T) =>
  ({
    read: { ...probe, target: operations.read },
    write: { ...probe, target: operations.write },
  }) as const;
const window = (offset: number) => ({
  startedAt: start + offset,
  completedAt: start + offset + 8,
});
const sample = (offset: number) => ({ run, ...window(offset) });
const service = (offset: number) =>
  ({
    ...sample(offset),
    actor: controlRef,
    backend: retired.backend,
    status: 200,
  }) as const;
const served = (offset: number) =>
  ({ ...sample(offset), actor: sessionRef, status: 200 }) as const;
const denial = (offset: number) => {
  const block = { ...sample(offset), status: 403 } as const;
  return {
    ...window(offset),
    health: { ...service(offset), target: operations.health },
    control: pair(service(offset)),
    originalSubject: pair({
      ...block,
      backend: retired.backend,
      actor: assertionRef,
      decision: "grant-revoked",
    } as const),
    routes: Array.map(routes, (route) => ({
      anonymous: pair({ ...block, route, actor: null }),
      formerClient: pair({ ...block, route, actor: sessionRef }),
    })),
  };
};
const replacement = {
  origin: retired.origin,
  previewId: "third",
  backend: "api-third",
  dataDigest: "6".repeat(64),
};
const event = { run, previewId: retired.previewId };
const readback = (offset: number) => ({
  ...served(offset),
  ...replacement,
  actor: controlRef,
  target: operations.read,
});
const trace = {
  context,
  original,
  sessionStartedAt: start,
  sessionExpiresAt: start + 60000,
  before: {
    ...window(0),
    retired: { stack: retired, ...served(0), target: operations.read },
    sibling: { stack: sibling, ...served(0), target: operations.read },
    originalSubject: pair({
      ...served(0),
      actor: assertionRef,
      backend: retired.backend,
    }),
    routes: Array.map(routes, (route) => pair({ ...served(0), route })),
  },
  revocation: {
    run,
    at: start + 10,
    backend: original.backend,
    subject: original.subject,
  },
  beforeRemoval: denial(20),
  removal: { ...event, at: start + 30, state: "requested" },
  afterRemoval: denial(40),
  propagation: {
    ...event,
    at: start + 50,
    state: "still-removing",
    independentlyPresent: true,
  },
  absence: { ...event, at: start + 60, independentlyAbsent: true },
  replacement: {
    ...replacement,
    run,
    at: start + 70,
    subject: "worker:edge:preview:third",
  },
  reuse: readback(80),
  afterReplacement: {
    ...denial(90),
    completedAt: start + 99,
    replacementControl: {
      ...readback(90),
      startedAt: start + 98,
      completedAt: start + 99,
    },
  },
  surviving: { ...served(100), stack: sibling, target: operations.read },
} as const satisfies typeof RevocationTrace.Encoded;

const refuse = Effect.fnUntraced(function* (
  reason: RevocationError["reason"],
  evidence: unknown,
  registration: unknown = trial,
) {
  const error = yield* Effect.flip(
    assessPreviewRevocation(registration, evidence),
  );
  expect(error.reason).toBe(reason);
});

test("accept a complete trace for the recorded preview and its healthy sibling as advisory evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(trace.surviving.completedAt);
      const result = yield* assessPreviewRevocation(trial, trace);
      expect(result).toMatchObject({
        advisory: true,
        run: context.run,
        observedAt: trace.surviving.completedAt,
      });
      expect(
        yield* Schema.encodeEffect(RevocationTrial)(
          yield* Schema.decodeEffect(RevocationTrial)(trial),
        ),
      ).toEqual(trial);
      expect(
        yield* Schema.encodeEffect(RevocationTrace)(
          yield* Schema.decodeEffect(RevocationTrace)(trace),
        ),
      ).toEqual(trace);
      yield* TestClock.setTime(trace.surviving.completedAt - 1);
      yield* refuse("timing", trace);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("validate the independently supplied registration before judging any evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const bad of [
        {
          operations: {
            ...operations,
            read: { ...operations.read, path: "/x/../y" },
          },
        },
        {
          operations: {
            ...operations,
            write: { ...operations.write, path: "/other" },
          },
        },
        {
          operations: {
            ...operations,
            write: { ...operations.write, bodyDigest: "short" },
          },
        },
        { operations: { ...operations, health: operations.read } },
        {
          routes: [
            { ...routes[0], backend: sibling.backend },
            ...routes.slice(1),
          ],
        },
        { context: { ...context, sessionRef: "short" } },
        { context: { ...context, controlRef: sessionRef } },
        { context: { ...context, worker: "" } },
        { context: { ...context, run: "short" } },
        { context: { ...context, audience: "" } },
        { context: { ...context, issuer: "http://issuer.example.org" } },
        { context: { ...context, control: context.client.principal } },
        { retired: { ...retired, previewId: "/" } },
        { retired: { ...retired, backend: "" } },
        { sibling: { ...sibling, dataDigest: "short" } },
        { sibling: { ...sibling, candidateId: retired.candidateId } },
        { sibling: { ...sibling, backend: retired.backend } },
        { sibling: { ...sibling, previewId: retired.previewId } },
        { sibling: { ...sibling, dataDigest: retired.dataDigest } },
        { sibling: { ...sibling, origin: routes[1].origin } },
        { routes: [...routes, routes[0]] },
        { routes: routes.slice(1) },
        { routes: [{ ...routes[0], generation: 1 }, ...routes.slice(1)] },
        {
          routes: [
            ...routes,
            {
              ...routes[1],
              origin: "https://future.example.org",
              generation: 3,
            },
          ],
        },
        { routes: routes.filter((route) => route !== routes[2]) },
        { routes: routes.slice(0, -1) },
        { routes: routes.filter((route) => route.generation === 2) },
        { routes: routes.filter((route) => route !== routes[1]) },
      ])
        yield* refuse("registration", trace, { ...trial, ...bad });
    }),
  ));

const stages = ["beforeRemoval", "afterRemoval", "afterReplacement"] as const;
test("prove the prior session worked on every route before revoking its access", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { before } = trace;
      const {
        routes: [first, ...rest],
      } = before;
      for (const method of ["read", "write"] as const) {
        for (const patch of [
          { actor: controlRef },
          { run: context.controlRef },
          { route: routes[1] },
          { route: { ...routes[0], backend: sibling.backend } },
          { target: { ...first[method].target, path: "/other" } },
        ]) {
          const bad = { ...first, [method]: { ...first[method], ...patch } };
          yield* refuse("coverage", {
            ...trace,
            before: { ...before, routes: [bad, ...rest] },
          });
        }
      }
      yield* refuse("coverage", {
        ...trace,
        before: { ...before, routes: rest },
      });
      yield* refuse("evidence", {
        ...trace,
        before: {
          ...before,
          routes: [{ ...first, read: { ...first.read, status: 403 } }, ...rest],
        },
      });
      yield* refuse("identity", {
        ...trace,
        before: {
          ...before,
          retired: { ...before.retired, actor: controlRef },
        },
      });
    }),
  ));

test("every registered origin needs both clients denied throughout the trial", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of stages) {
        const current = trace[stage];
        const check = (entries: unknown, reason: RevocationError["reason"]) =>
          refuse(reason, {
            ...trace,
            [stage]: { ...current, routes: entries },
          });
        for (const entry of current.routes) {
          const rest = current.routes.filter((other) => other !== entry);
          yield* check(rest, "coverage");
          yield* check([...current.routes, entry], "coverage");
          for (const client of ["anonymous", "formerClient"] as const) {
            for (const key of ["read", "write"] as const) {
              const change = (patch: unknown) => [
                { ...entry, [client]: { ...entry[client], [key]: patch } },
                ...rest,
              ];
              const probe = entry[client][key];
              yield* check(
                change({
                  ...probe,
                  target: { ...probe.target, path: "/other" },
                }),
                "coverage",
              );
              if (key === "write")
                yield* check(
                  change({
                    ...probe,
                    target: { ...probe.target, bodyDigest: "8".repeat(64) },
                  }),
                  "coverage",
                );
              for (const status of [200, 302, 404, 503, undefined]) {
                yield* check(change({ ...probe, status }), "evidence");
              }
              yield* check(
                change({ ...probe, route: { ...probe.route, generation: 3 } }),
                "coverage",
              );
              yield* check(change({ ...probe, run: controlRef }), "coverage");
              yield* check(
                change({ ...probe, completedAt: current.completedAt + 1 }),
                "coverage",
              );
              if (client === "formerClient")
                yield* check(
                  change({ ...probe, actor: controlRef }),
                  "coverage",
                );
            }
          }
        }
      }
    }),
  ));

test("bind health and every API read and write to the original backend and exact actor", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of stages) {
        const round = trace[stage];
        const check = (patch: unknown, reason: RevocationError["reason"]) =>
          refuse(reason, { ...trace, [stage]: patch });
        yield* check(
          { ...round, health: { ...round.health, status: 503 } },
          "evidence",
        );
        yield* check(
          { ...round, health: { ...round.health, backend: sibling.backend } },
          "identity",
        );
        yield* check(
          { ...round, health: { ...round.health, target: operations.read } },
          "identity",
        );
        for (const role of ["control", "originalSubject"] as const) {
          for (const method of ["read", "write"] as const) {
            const alter = (patch: object) => ({
              ...round,
              [role]: {
                ...round[role],
                [method]: { ...round[role][method], ...patch },
              },
            });
            for (const bad of [
              { actor: sessionRef },
              { backend: sibling.backend },
              { run: assertionRef },
              { startedAt: start },
              { target: { ...operations[method], path: "/other" } },
            ])
              yield* check(alter(bad), "identity");
            if (method === "write")
              yield* check(
                alter({
                  target: { ...operations.write, bodyDigest: "8".repeat(64) },
                }),
                "identity",
              );
            yield* check(alter({ status: 503 }), "evidence");
            yield* check(
              alter({ status: role === "control" ? 403 : 200 }),
              "evidence",
            );
            yield* check(
              alter({
                target: operations[method === "read" ? "write" : "read"],
              }),
              "evidence",
            );
            if (role === "originalSubject")
              yield* check(alter({ decision: "expired" }), "evidence");
          }
        }
      }
    }),
  ));

test("refuse substituted identities, missing propagation evidence and unconfirmed reuse", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const bad of [
        { context: { ...context, audience: "api-b" } },
        { context: { ...context, account: "b".repeat(32) } },
        { context: { ...context, run: "e".repeat(64) } },
        {
          before: {
            ...trace.before,
            retired: { ...trace.before.retired, stack: sibling },
          },
        },
        { original: { ...original, subject: trace.replacement.subject } },
        { original: { ...original, previewId: sibling.previewId } },
        { original: { ...original, audience: "other" } },
        { original: { ...original, issuer: "https://other.example.org" } },
        { original: { ...original, actor: controlRef } },
        { original: { ...original, backend: sibling.backend } },
        {
          revocation: {
            ...trace.revocation,
            subject: trace.replacement.subject,
          },
        },
        { revocation: { ...trace.revocation, backend: sibling.backend } },
        { removal: { ...trace.removal, previewId: sibling.previewId } },
        { propagation: { ...trace.propagation, previewId: sibling.previewId } },
        { absence: { ...trace.absence, previewId: sibling.previewId } },
        { replacement: { ...trace.replacement, origin: sibling.origin } },
        { replacement: { ...trace.replacement, subject: original.subject } },
        { reuse: { ...trace.reuse, origin: sibling.origin } },
        { reuse: { ...trace.reuse, actor: sessionRef } },
        { reuse: { ...trace.reuse, backend: retired.backend } },
        { reuse: { ...trace.reuse, dataDigest: sibling.dataDigest } },
        { reuse: { ...trace.reuse, target: operations.health } },
        { reuse: { ...trace.reuse, previewId: retired.previewId } },
      ])
        yield* refuse("identity", { ...trace, ...bad });
      for (const stack of [retired, sibling]) {
        const { backend, previewId, dataDigest } = stack;
        for (const patch of [
          { backend },
          { dataDigest },
          { previewId, subject: "worker:edge:preview:" + previewId },
        ]) {
          const { subject, ...readback } = {
            subject: trace.replacement.subject,
            ...patch,
          };
          yield* refuse("identity", {
            ...trace,
            replacement: { ...trace.replacement, ...readback, subject },
            reuse: { ...trace.reuse, ...readback },
            afterReplacement: {
              ...trace.afterReplacement,
              replacementControl: {
                ...trace.afterReplacement.replacementControl,
                ...readback,
              },
            },
          });
        }
      }
      for (const bad of [
        { original: { ...original, subject: "worker:edge" } },
        { sessionStartedAt: 0 },
        { beforeRemoval: undefined },
        { afterRemoval: undefined },
        { afterReplacement: undefined },
        { propagation: undefined },
        { propagation: { ...trace.propagation, independentlyPresent: false } },
        { propagation: { ...trace.propagation, state: "removed" } },
        { absence: { ...trace.absence, independentlyAbsent: false } },
        { absence: { ...trace.removal, providerDeleted: true } },
        { reuse: undefined },
        { reuse: { ...trace.reuse, status: 403 } },
        { surviving: { ...trace.surviving, status: 502 } },
        { extra: "unexpected" },
      ])
        yield* refuse("evidence", { ...trace, ...bad });
      yield* refuse("sibling", {
        ...trace,
        before: {
          ...trace.before,
          sibling: { ...trace.before.sibling, stack: retired },
        },
      });
      for (const change of [
        { backend: retired.backend },
        { dataDigest: retired.dataDigest },
        { previewId: "third" },
        { generation: 2 },
      ]) {
        yield* refuse("sibling", {
          ...trace,
          surviving: { ...trace.surviving, stack: { ...sibling, ...change } },
        });
      }
    }),
  ));

test("complete each round within the observed phase and session lifetimes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        before,
        beforeRemoval,
        afterRemoval,
        afterReplacement,
        propagation,
        absence,
        replacement,
        reuse,
      } = trace;
      for (const bad of [
        { original: { ...original, issuedAt: start + 1 } },
        { sessionStartedAt: start + 1 },
        { original: { ...original, expiresAt: afterReplacement.completedAt } },
        { sessionExpiresAt: afterReplacement.completedAt },
        { before: { ...before, completedAt: trace.revocation.at } },
        { beforeRemoval: { ...beforeRemoval, startedAt: trace.revocation.at } },
        { beforeRemoval: { ...beforeRemoval, completedAt: trace.removal.at } },
        { afterRemoval: { ...afterRemoval, startedAt: trace.removal.at } },
        { afterRemoval: { ...afterRemoval, completedAt: propagation.at } },
        { propagation: { ...propagation, at: absence.at } },
        { absence: { ...absence, at: replacement.at } },
        { reuse: { ...reuse, startedAt: replacement.at } },
        {
          afterReplacement: {
            ...afterReplacement,
            startedAt: reuse.completedAt,
          },
        },
        {
          afterReplacement: {
            ...afterReplacement,
            completedAt: trace.surviving.startedAt,
          },
        },
      ])
        yield* refuse("timing", { ...trace, ...bad });
    }),
  ));

test("bind baseline and surviving probes to the registered read, write, actor and run", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { before, surviving } = trace;
      for (const field of [
        "revocation",
        "removal",
        "propagation",
        "absence",
        "replacement",
        "reuse",
      ] as const) {
        yield* refuse("identity", {
          ...trace,
          [field]: { ...trace[field], run: sessionRef },
        });
      }
      for (const patch of [
        { actor: controlRef },
        { run: sessionRef },
        { target: operations.health },
      ]) {
        yield* refuse("identity", {
          ...trace,
          before: { ...before, sibling: { ...before.sibling, ...patch } },
        });
        yield* refuse("identity", {
          ...trace,
          surviving: { ...surviving, ...patch },
        });
      }
      for (const method of ["read", "write"] as const) {
        const probe = before.originalSubject[method];
        for (const patch of [
          { actor: controlRef },
          { backend: sibling.backend },
          { run: controlRef },
          { target: { ...probe.target, path: "/other" } },
        ]) {
          yield* refuse("identity", {
            ...trace,
            before: {
              ...before,
              originalSubject: {
                ...before.originalSubject,
                [method]: { ...probe, ...patch },
              },
            },
          });
        }
      }
      const changed = {
        ...operations,
        read: { ...operations.read, path: "/other" },
        write: { ...operations.write, path: "/other" },
      };
      yield* refuse("identity", trace, { ...trial, operations: changed });
    }),
  ));

test("the authorised control must still read the replacement at the stable URL inside the last round", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const round = trace.afterReplacement;
      const final = round.replacementControl;
      const check = (
        replacementControl: unknown,
        reason: RevocationError["reason"],
      ) =>
        refuse(reason, {
          ...trace,
          afterReplacement: { ...round, replacementControl },
        });
      yield* check(undefined, "evidence");
      yield* check({ ...final, status: 403 }, "evidence");
      yield* check(trace.reuse, "timing");
      yield* check(
        { ...final, startedAt: round.startedAt, completedAt: round.startedAt },
        "timing",
      );
      yield* check({ ...final, completedAt: round.completedAt + 1 }, "timing");
      for (const patch of [
        { run: controlRef },
        { actor: sessionRef },
        { origin: sibling.origin },
        { previewId: retired.previewId },
        { backend: sibling.backend },
        { dataDigest: retired.dataDigest },
        { target: operations.health },
      ]) {
        yield* check({ ...final, ...patch }, "identity");
      }
    }),
  ));
