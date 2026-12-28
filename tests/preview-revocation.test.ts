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
  Has<"RevocationTrialTime", Trace["surviving"]["at"]>,
];

const start = 1_700_000_000_000;
const context = {
  run: "f".repeat(64),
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
const routes = [
  { origin: retired.origin, generation: 2, kind: "preview" },
  { origin: "https://v2-a.example.org", generation: 2, kind: "deployment" },
  { origin: "https://v1-a.example.org", generation: 1, kind: "deployment" },
  { origin: "https://v0-a.example.org", generation: 0, kind: "deployment" },
  { origin: "https://alt-a.example.org", generation: 2, kind: "alternate" },
] as const;
const trial = {
  context,
  retired,
  sibling,
  routes,
} satisfies typeof RevocationTrial.Encoded;
const allowed = { read: 200, write: 200 } as const;
const forbidden = { read: 403, write: 403 } as const;
const round = {
  at: start + 2,
  healthy: 200,
  control: allowed,
  originalSubject: forbidden,
  decision: "grant-revoked",
  routes: Array.map(routes, (route) => ({
    route,
    anonymous: forbidden,
    formerClient: forbidden,
  })),
} as const;
const original = {
  previewId: retired.previewId,
  backend: retired.backend,
  subject: "worker:edge:preview:first",
  issuedAt: start - 1000,
  expiresAt: start + 30000,
};
const trace = {
  context,
  original,
  sessionExpiresAt: start + 60000,
  before: {
    at: start,
    retired: { stack: retired, status: 200 },
    sibling: { stack: sibling, status: 200 },
    originalSubject: allowed,
  },
  revocation: {
    at: start + 1,
    backend: original.backend,
    subject: original.subject,
  },
  beforeRemoval: round,
  removal: { at: start + 3, previewId: retired.previewId },
  afterRemoval: { ...round, at: start + 4 },
  absence: {
    at: start + 5,
    previewId: retired.previewId,
    independentlyAbsent: true,
  },
  replacement: {
    at: start + 6,
    origin: retired.origin,
    previewId: "third",
    subject: "worker:edge:preview:third",
  },
  afterReplacement: {
    ...round,
    at: start + 7,
    routes: Array.reverse(round.routes),
  },
  surviving: { at: start + 8, stack: sibling, status: 200 },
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
      yield* TestClock.setTime(trace.surviving.at);
      const result = yield* assessPreviewRevocation(trial, trace);
      expect(result).toMatchObject({
        advisory: true,
        run: context.run,
        checkedAt: trace.surviving.at,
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
      yield* TestClock.setTime(trace.surviving.at - 1);
      yield* refuse("timing", trace);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("validate the independently supplied registration before judging any evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const bad of [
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
        { routes: routes.slice(0, -1) },
        { routes: routes.filter((route) => route.generation === 2) },
        { routes: routes.filter((route) => route !== routes[1]) },
      ])
        yield* refuse("registration", trace, { ...trial, ...bad });
    }),
  ));

test("every registered hostname and generation needs both clients denied in every round", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const stage of [
        "beforeRemoval",
        "afterRemoval",
        "afterReplacement",
      ] as const) {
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
          yield* check(
            [...rest, { ...entry, route: { ...entry.route, generation: 3 } }],
            "coverage",
          );
          for (const client of ["anonymous", "formerClient"]) {
            for (const key of ["read", "write"]) {
              for (const status of [200, 302, 404, 503, undefined]) {
                yield* check(
                  [
                    ...rest,
                    { ...entry, [client]: { ...forbidden, [key]: status } },
                  ],
                  "evidence",
                );
              }
            }
          }
        }
        for (const bad of [
          { healthy: 503 },
          { control: { ...allowed, write: 403 } },
          { originalSubject: { ...forbidden, read: 200 } },
          { originalSubject: { ...forbidden, write: 503 } },
          { decision: "expired" },
        ])
          yield* refuse("evidence", {
            ...trace,
            [stage]: { ...current, ...bad },
          });
      }
    }),
  ));

test("refuse substituted identities, stale sessions and provider deletion without readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const bad of [
        { context: { ...context, audience: "api-b" } },
        { context: { ...context, issuer: "https://production.example.org" } },
        { context: { ...context, account: "b".repeat(32) } },
        { context: { ...context, run: "e".repeat(64) } },
        { original: { ...original, subject: trace.replacement.subject } },
        {
          revocation: {
            ...trace.revocation,
            subject: trace.replacement.subject,
          },
        },
        { original: { ...original, backend: sibling.backend } },
        { removal: { ...trace.removal, previewId: sibling.previewId } },
        { absence: { ...trace.absence, previewId: sibling.previewId } },
        { replacement: { ...trace.replacement, origin: sibling.origin } },
        {
          replacement: {
            ...trace.replacement,
            previewId: retired.previewId,
            subject: original.subject,
          },
        },
      ])
        yield* refuse("identity", { ...trace, ...bad });
      for (const bad of [
        { original: { ...original, subject: "worker:edge" } },
        { before: { ...trace.before, at: 0 } },
        { before: { ...trace.before, originalSubject: forbidden } },
        { beforeRemoval: undefined },
        { afterRemoval: undefined },
        { absence: { ...trace.absence, independentlyAbsent: false } },
        { absence: { ...trace.removal, providerDeleted: true } },
        { afterReplacement: undefined },
        { surviving: { ...trace.surviving, status: 502 } },
        { extra: "unexpected" },
      ])
        yield* refuse("evidence", { ...trace, ...bad });
      for (const bad of [
        { original: { ...original, issuedAt: start + 1 } },
        { original: { ...original, expiresAt: trace.afterReplacement.at } },
        { sessionExpiresAt: trace.afterReplacement.at },
        { revocation: { ...trace.revocation, at: round.at } },
        { removal: { ...trace.removal, at: round.at } },
        { absence: { ...trace.absence, at: trace.replacement.at } },
        { afterReplacement: round },
        { surviving: { ...trace.surviving, at: trace.afterReplacement.at } },
      ])
        yield* refuse("timing", { ...trace, ...bad });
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
