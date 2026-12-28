import { expect, test } from "bun:test";

import { type Brand, Effect, Schema } from "effect";
import { TestClock } from "effect/testing";

import {
  assessPreviewRevocation,
  RevocationTrace,
  RevocationTrial,
  type RevocationError,
} from "../src/hosts/preview-revocation.ts";
import { start, trial, trace } from "./preview-revocation-fixture.ts";

type Has<T extends string, Value extends Brand.Brand<T>> = Value;
type Trial = typeof RevocationTrial.Type;
type Trace = typeof RevocationTrace.Type;
export type Contract = [
  Has<"CandidateId", Trial["retired"]["candidateId"]>,
  Has<"CandidateGeneration", Trial["retired"]["generation"]>,
  Has<"WorkerPreviewId", Trial["retired"]["previewId"]>,
  Has<"PreviewApiOrigin", Trial["apiOrigin"]>,
  Has<"PreviewStoreId", Trial["retired"]["storeId"]>,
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

const { apiOrigin, context, operations, retired, routes, sibling } = trial;
const { sessionRef, assertionRef, controlRef } = context;
const { original } = trace;
const otherApi = "https://other.example.org";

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
        { apiOrigin: "https://Private.example.org" },
        { apiOrigin: apiOrigin + "/other" },
        { apiOrigin: "http://private.example.org" },
        { apiOrigin: sibling.origin },
        { apiOrigin: routes[1].origin },
        { retired: { ...retired, dataDigest: operations.write.bodyDigest } },
        { sibling: { ...sibling, dataDigest: operations.write.bodyDigest } },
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
        { sibling: { ...sibling, storeId: retired.storeId } },
        { retired: { ...retired, storeId: "" } },
        { sibling: { ...sibling, previewId: retired.previewId } },
        { sibling: { ...sibling, dataDigest: retired.dataDigest } },
        { sibling: { ...sibling, origin: routes[1].origin } },
        { routes: [...routes, routes[0]] },
        {
          routes: [
            ...routes.slice(0, 3),
            { ...routes[3], generation: -1 },
            routes[4],
          ],
        },
        {
          routes: [
            ...routes.slice(0, 3),
            { ...routes[3], generation: 0.5 },
            routes[4],
          ],
        },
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
          yield* refuse("route" in patch ? "coverage" : "identity", {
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

test("confirm baseline reads return the retiring marker and authorised writes take effect", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { before } = trace;
      for (const [method, patch, reason] of [
        ["read", { dataDigest: sibling.dataDigest }, "evidence"],
        ["read", { mutationApplied: true }, "evidence"],
        [
          "read",
          { completedAt: before.originalSubject.write.startedAt },
          "timing",
        ],
        ["write", { mutationApplied: false }, "evidence"],
        ["read", { storeId: sibling.storeId }, "evidence"],
        ["write", { storeId: sibling.storeId }, "evidence"],
        ["write", { outOfScopeMutations: true }, "evidence"],
        ["write", { outOfScopeMutations: undefined }, "evidence"],
      ] as const) {
        const subject = before.originalSubject;
        yield* refuse(reason, {
          ...trace,
          before: {
            ...before,
            originalSubject: {
              ...subject,
              [method]: { ...subject[method], ...patch },
            },
          },
        });
        for (const pair of before.routes) {
          const routes = before.routes.map((entry) =>
            entry === pair
              ? { ...pair, [method]: { ...pair[method], ...patch } }
              : entry,
          );
          yield* refuse(reason, { ...trace, before: { ...before, routes } });
        }
      }
    }),
  ));

const badDenials = [
  { protectedDataDisclosed: true },
  { protectedDataDisclosed: undefined },
  { mutationApplied: true },
  { mutationApplied: undefined },
];

const badAccessDenials = [
  ...badDenials,
  { decision: undefined },
  { decision: "grant-revoked" },
];
test("reject anonymous access and backend denials while the original grant is live", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { before } = trace;
      for (const entry of before.routes) {
        const { anonymous } = entry;
        const rest = before.routes.filter((other) => other !== entry);
        for (const key of ["read", "write"] as const) {
          for (const bad of [...badAccessDenials, { status: 200 }]) {
            const probe = { ...anonymous[key], ...bad };
            const changed = {
              ...entry,
              anonymous: { ...anonymous, [key]: probe },
            };
            yield* refuse("evidence", {
              ...trace,
              before: { ...before, routes: [changed, ...rest] },
            });
          }
        }
      }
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
              for (const patch of badAccessDenials)
                yield* check(change({ ...probe, ...patch }), "evidence");
              yield* check(
                change({
                  ...probe,
                  target: { ...probe.target, path: "/other" },
                }),
                "identity",
              );
              if (key === "write")
                yield* check(
                  change({
                    ...probe,
                    target: { ...probe.target, bodyDigest: "8".repeat(64) },
                  }),
                  "identity",
                );
              for (const status of [200, 302, 404, 503, undefined]) {
                yield* check(change({ ...probe, status }), "evidence");
              }
              yield* check(
                change({ ...probe, route: { ...probe.route, generation: 3 } }),
                "coverage",
              );
              yield* check(change({ ...probe, run: controlRef }), "identity");
              yield* check(
                change({ ...probe, completedAt: current.completedAt + 1 }),
                "timing",
              );
              if (stage === "afterReplacement")
                yield* check(
                  change({
                    ...probe,
                    completedAt:
                      trace.afterReplacement.replacementControl.startedAt,
                  }),
                  "timing",
                );
              if (client === "formerClient")
                yield* check(
                  change({ ...probe, actor: controlRef }),
                  "identity",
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
          { ...round, health: { ...round.health, mutationApplied: true } },
          "evidence",
        );
        yield* check(
          { ...round, health: { ...round.health, apiOrigin: otherApi } },
          "identity",
        );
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
              { apiOrigin: otherApi },
              { backend: sibling.backend },
              { run: assertionRef },
              { target: { ...operations[method], path: "/other" } },
            ])
              yield* check(alter(bad), "identity");
            if (stage === "afterReplacement")
              yield* check(
                alter({
                  completedAt:
                    trace.afterReplacement.replacementControl.startedAt,
                }),
                "timing",
              );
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
            if (role === "originalSubject") {
              yield* check(alter({ decision: "expired" }), "evidence");
              for (const patch of badDenials)
                yield* check(alter(patch), "evidence");
            } else {
              yield* check(alter({ storeId: sibling.storeId }), "evidence");
              if (method === "read")
                yield* check(alter({ mutationApplied: true }), "evidence");
              if (method === "write") {
                yield* check(alter({ outOfScopeMutations: true }), "evidence");
                yield* check(
                  alter({ outOfScopeMutations: undefined }),
                  "evidence",
                );
              }
              yield* check(
                alter(
                  method === "read"
                    ? { dataDigest: retired.dataDigest }
                    : { mutationApplied: false },
                ),
                "evidence",
              );
            }
          }
        }
      }
    }),
  ));

test("every denied operation needs verified healthy controls throughout its interval", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of stages) {
        const round = trace[stage];
        const control = round.control;
        const denied = round.originalSubject.read;
        for (const [patch, reason] of [
          [{ verifiedThroughout: false }, "evidence"],
          [{ verifiedThroughout: undefined }, "evidence"],
          [{ completedAt: denied.startedAt - 1 }, "timing"],
          [{ completedAt: denied.completedAt - 1 }, "timing"],
          [{ startedAt: denied.startedAt + 1 }, "timing"],
          [{ startedAt: denied.completedAt + 1 }, "timing"],
        ] as const) {
          for (const bad of [
            { health: { ...round.health, ...patch } },
            { sibling: { ...round.sibling, ...patch } },
            { control: { ...control, read: { ...control.read, ...patch } } },
            { control: { ...control, write: { ...control.write, ...patch } } },
          ])
            yield* refuse(reason, { ...trace, [stage]: { ...round, ...bad } });
        }
        // Keep every other request inside the control span.
        const health = { ...round.health, startedAt: denied.startedAt };
        for (const method of ["read", "write"] as const) {
          const early = (probe: object) => ({
            ...probe,
            startedAt: round.startedAt,
          });
          const subject = round.originalSubject;
          yield* refuse("timing", {
            ...trace,
            [stage]: {
              ...round,
              health,
              originalSubject: { ...subject, [method]: early(subject[method]) },
            },
          });
          const [route, ...rest] = round.routes;
          for (const client of ["anonymous", "formerClient"] as const) {
            const pair = route[client];
            const bad = {
              ...route,
              [client]: { ...pair, [method]: early(pair[method]) },
            };
            yield* refuse("timing", {
              ...trace,
              [stage]: { ...round, health, routes: [bad, ...rest] },
            });
          }
        }
      }
    }),
  ));

test("identify the registered route or sibling on a failed session probe", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const round = trace.beforeRemoval;
      const [entry, ...rest] = round.routes;
      const formerClient = {
        ...entry.formerClient,
        write: { ...entry.formerClient.write, actor: controlRef },
      };
      for (const [patch, origin, method] of [
        [
          { routes: [{ ...entry, formerClient }, ...rest] },
          routes[0].origin,
          "PUT",
        ],
        [
          { sibling: { ...round.sibling, actor: controlRef } },
          sibling.origin,
          "GET",
        ],
      ] as const) {
        const error = yield* Effect.flip(
          assessPreviewRevocation(trial, {
            ...trace,
            beforeRemoval: { ...round, ...patch },
          }),
        );
        expect(error).toMatchObject({
          reason: "identity",
          edgeProbe: { phase: "beforeRemoval", origin, method },
        });
      }
    }),
  ));

test("identify the exact API probe outside its phase", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const phase of ["before", ...stages] as const) {
        const round = trace[phase];
        const stale = {
          ...round.originalSubject.write,
          startedAt: round.startedAt - 1,
        };
        const error = yield* Effect.flip(
          assessPreviewRevocation(trial, {
            ...trace,
            [phase]: {
              ...round,
              originalSubject: { ...round.originalSubject, write: stale },
            },
          }),
        );
        expect(error).toMatchObject({
          reason: "timing",
          apiProbe: { phase, role: "originalSubject", method: "PUT" },
        });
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
        { original: { ...original, apiOrigin: otherApi } },
        { revocation: { ...trace.revocation, apiOrigin: otherApi } },
        { clientRevocation: { ...trace.clientRevocation, actor: controlRef } },
        {
          clientRevocation: {
            ...trace.clientRevocation,
            previewId: sibling.previewId,
          },
        },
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
      yield* refuse("identity", trace, { ...trial, apiOrigin: otherApi });
      const collisions = [retired, sibling].flatMap(
        ({ backend, storeId, dataDigest, previewId }) => [
          { backend },
          { storeId },
          { dataDigest },
          { previewId, subject: "worker:edge:preview:" + previewId },
        ],
      );
      for (const patch of [
        ...collisions,
        { dataDigest: operations.write.bodyDigest },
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
            replacementServing: {
              ...trace.afterReplacement.replacementServing,
              ...readback,
            },
            replacementControl: {
              ...trace.afterReplacement.replacementControl,
              ...readback,
            },
          },
        });
      }
      for (const bad of [
        { original: { ...original, subject: "worker:edge" } },
        { sessionStartedAt: 0 },
        { clientRevocation: undefined },
        { clientRevocation: { ...trace.clientRevocation, scope: "session" } },
        { beforeRemoval: undefined },
        { afterRemoval: undefined },
        { afterReplacement: undefined },
        { propagation: undefined },
        { propagation: { ...trace.propagation, verifiedThroughout: false } },
        { propagation: { ...trace.propagation, state: "queued" } },
        { propagation: { ...trace.propagation, startedAt: undefined } },
        { propagation: { ...trace.propagation, completedAt: undefined } },
        { propagation: { ...trace.propagation, independentlyPresent: false } },
        { propagation: { ...trace.propagation, state: "removed" } },
        { absence: { ...trace.absence, independentlyAbsent: false } },
        { absence: { ...trace.removal, providerDeleted: true } },
        { reuse: undefined },
        { reuse: { ...trace.reuse, mutationApplied: true } },
        { surviving: { ...trace.surviving, mutationApplied: true } },
        { surviving: { ...trace.surviving, mutationApplied: undefined } },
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

test("check the same session and sibling marker during every denial round", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of stages) {
        const round = trace[stage];
        const check = (patch: object, reason: RevocationError["reason"]) =>
          refuse(reason, {
            ...trace,
            [stage]: { ...round, sibling: { ...round.sibling, ...patch } },
          });
        yield* check({ actor: controlRef }, "identity");
        yield* check({ status: 503 }, "evidence");
        yield* check({ mutationApplied: true }, "evidence");
        yield* check(
          { stack: { ...sibling, dataDigest: operations.write.bodyDigest } },
          "sibling",
        );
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
      const [first, ...rest] = before.routes;
      const completedAt = before.originalSubject.write.startedAt;
      const startedAt = before.retired.completedAt;
      const { originalSubject } = before;
      for (const key of ["retired", "sibling"] as const) {
        yield* refuse("evidence", {
          ...trace,
          before: {
            ...before,
            [key]: { ...before[key], mutationApplied: true },
          },
        });
        yield* refuse("timing", {
          ...trace,
          before: { ...before, [key]: { ...before[key], completedAt } },
        });
      }
      for (const [method, patch] of [
        ["read", { completedAt }],
        ["write", { startedAt }],
      ] as const) {
        const anonymous = {
          ...first.anonymous,
          [method]: { ...first.anonymous[method], ...patch },
        };
        for (const change of [
          { routes: [{ ...first, anonymous }, ...rest] },
          {
            routes: [
              { ...first, [method]: { ...first[method], ...patch } },
              ...rest,
            ],
          },
          {
            originalSubject: {
              ...originalSubject,
              [method]: { ...originalSubject[method], ...patch },
            },
          },
        ])
          yield* refuse("timing", {
            ...trace,
            before: { ...before, ...change },
          });
      }
      for (const bad of [
        { original: { ...original, issuedAt: start } },
        { sessionStartedAt: start },
        {
          clientRevocation: {
            ...trace.clientRevocation,
            at: trace.revocation.at,
          },
        },
        {
          clientRevocation: {
            ...trace.clientRevocation,
            at: beforeRemoval.startedAt,
          },
        },
        { reuse: { ...reuse, startedAt: reuse.completedAt } },
        { sessionStartedAt: start + 1 },
        { original: { ...original, expiresAt: afterReplacement.completedAt } },
        { sessionExpiresAt: afterReplacement.completedAt },
        { before: { ...before, completedAt: trace.revocation.at } },
        { beforeRemoval: { ...beforeRemoval, startedAt: trace.revocation.at } },
        { beforeRemoval: { ...beforeRemoval, completedAt: trace.removal.at } },
        { afterRemoval: { ...afterRemoval, startedAt: trace.removal.at } },
        { propagation: { ...propagation, startedAt: trace.removal.at } },
        { propagation: { ...propagation, startedAt: afterRemoval.startedAt } },
        {
          propagation: {
            ...propagation,
            startedAt: afterRemoval.completedAt + 1,
          },
        },
        {
          propagation: {
            ...propagation,
            completedAt: afterRemoval.completedAt,
          },
        },
        {
          propagation: {
            ...propagation,
            completedAt: afterRemoval.startedAt + 1,
          },
        },
        { propagation: { ...propagation, completedAt: absence.at } },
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
        "clientRevocation",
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
          { apiOrigin: otherApi },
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

test("a hostname outage between successful replacement reads cannot establish denial", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const round = trace.afterReplacement;
      const span = round.replacementServing;
      const check = (
        replacementServing: unknown,
        reason: RevocationError["reason"],
      ) =>
        refuse(reason, {
          ...trace,
          afterReplacement: { ...round, replacementServing },
        });
      yield* check(undefined, "evidence");
      yield* check({ ...span, verifiedThroughout: false }, "evidence");
      yield* check({ ...span, status: 403 }, "evidence");
      yield* check({ ...span, mutationApplied: true }, "evidence");
      yield* check(
        { ...span, completedAt: round.originalSubject.read.startedAt },
        "timing",
      );
      yield* check(
        { ...span, startedAt: round.originalSubject.write.completedAt },
        "timing",
      );
      for (const patch of [
        { run: controlRef },
        { actor: sessionRef },
        { storeId: sibling.storeId },
        { origin: sibling.origin },
        { previewId: retired.previewId },
        { backend: sibling.backend },
        { target: operations.health },
        { dataDigest: sibling.dataDigest },
      ])
        yield* check({ ...span, ...patch }, "identity");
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
      yield* check({ ...final, mutationApplied: true }, "evidence");
      yield* check(trace.reuse, "timing");
      yield* check(
        { ...final, startedAt: round.routes[0].formerClient.read.completedAt },
        "timing",
      );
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
