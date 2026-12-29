import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { r42, signed } from "./incident-fixture.ts";
import {
  pullRenewalWarning,
  RenewalAssignment,
  RenewalSource,
} from "./renewal-warning.ts";
import { human, observer, reviewer } from "./signed-fixture.ts";

type Has<Name extends string, T extends Brand.Brand<Name>> = T;
type Notice = Parameters<Parameters<typeof pullRenewalWarning>[4]>[0];
export type Contract = [
  Has<"TeamId", typeof RenewalAssignment.Type.team>,
  Has<"GatewayId", typeof RenewalAssignment.Type.installation.worker>,
  Has<"DiagnosticServiceId", Notice["serviceId"]>,
  Has<"ServiceDependencySlot", Notice["slot"]>,
  Has<"DependencyExpiry", Notice["expiresAt"]>,
];
const header = "Cf-Access-Jwt-Assertion";
const setup = Effect.fnUntraced(function* (
  db: Database,
  time: "tracked" | "system" = "tracked",
) {
  const { registration, recipientToken, verify, clock, now, store } =
    yield* signed(db, undefined, time);
  const installation = {
    account: "1".repeat(32),
    worker: "2".repeat(32),
    origin: "https://control.example.org",
  };
  const routes = {
    scope: r42.scope,
    observer,
    serving: r42.release,
    candidate: { generation: 43, artifactDigest: "c".repeat(64) },
  };
  const watch = {
    routes,
    owner: human,
    slot: 1,
    kind: "credential",
    warnAt: now,
    expiresAt: now + 10_000,
  } as const;
  const team = "ops";
  const policy = {
    ...registration.rules.policy,
    members: [
      { team, principal: human },
      { team, principal: reviewer },
      { team: "backup", principal: human },
    ],
    grants: [
      { team, production: "Viewer", preview: null },
      { team: "backup", production: "Admin", preview: "Admin" },
    ],
  } as const;
  const { issuer, audience } = policy;
  const assignment = { installation, issuer, audience, team, watch };
  const revoked: string[] = [];
  const rules = { ...registration.rules, policy, revoked };
  const source = {
    assignment,
    registration: { ...registration, rules },
    pulse: { ...routes, receivedAt: now - 1 },
    retest: { watch, measuredAt: now - 1, result: "passed" },
  } satisfies typeof RenewalSource.Encoded;
  const iat = Math.floor(now / 1000) - 1;
  const token = yield* recipientToken(human, { iat });
  const notices: Notice[] = [];
  const pull = (
    current: () => unknown = () => source,
    assertion = token,
    time: Clock.Clock = clock,
    origin = installation.origin,
  ) =>
    pullRenewalWarning(
      assignment,
      current,
      verify,
      new Request(origin, {
        headers: { [header]: assertion },
      }),
      (notice) => {
        notices.push(notice);
      },
    ).pipe(Effect.provideService(Clock.Clock, time));
  return {
    pull,
    source,
    now,
    notices,
    clock,
    recipientToken,
    iat,
    store,
    verify,
    token,
  };
});

test("only the production owner receives the redacted deadline and monitor advice", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { pull, source, now, notices, clock, store } = yield* setup(db);
    const writes = store.writes();
    const codec = Schema.fromJsonString(RenewalSource);
    const record = yield* Schema.decodeEffect(RenewalSource)(source);
    expect(
      yield* Schema.decodeEffect(codec)(
        yield* Schema.encodeEffect(codec)(record),
      ),
    ).toEqual(record);
    yield* clock.setTime(now - 1);
    yield* pull();
    expect(notices).toEqual([]);
    yield* clock.setTime(now);
    yield* pull();
    const { watch } = record.assignment;
    const { organizationId, projectId, serviceId } = watch.routes.scope;
    expect(notices).toEqual([
      {
        organizationId,
        projectId,
        serviceId,
        environment: "production",
        kind: "credential",
        slot: watch.slot,
        expiresAt: watch.expiresAt,
        renewal: "due",
        checkedAt: Timestamp.make(now),
        advisory: true,
        risk: "access-loss",
        retest: "verify-authorized-operation",
        recommendation: "renew-and-retest",
      },
    ]);
    yield* pull(() => ({ ...source, pulse: null }));
    expect(notices[1]).toMatchObject({
      renewal: "due",
      recommendation: "alert-observer-loss",
    });
    for (const retest of [
      null,
      { ...source.retest, result: "failed" },
      { ...source.retest, measuredAt: now - 60_000 },
    ]) {
      const before = notices.length;
      yield* pull(() => ({
        ...source,
        registration: { ...source.registration, appliedAt: now - 60_000 },
        retest,
      }));
      expect(notices).toHaveLength(before + 1);
      expect(notices.at(-1)).toMatchObject({
        renewal: "due",
        recommendation: "check-dependency",
      });
    }
    // The dependency expires between verification and delivery.
    yield* pull(undefined, undefined, {
      ...clock,
      currentTimeMillisUnsafe: () => now + 10_000,
    });
    expect(notices.at(-1)).toMatchObject({
      renewal: "expired",
      recommendation: "restore-and-retest",
    });
    expect(store.writes()).toBe(writes);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an owner cannot borrow status from a different team or service, even at handoff", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { pull, source, now, notices, store } = yield* setup(db);
    const writes = store.writes();
    const { assignment, registration } = source;
    const { rules } = registration;
    const { policy } = rules;
    const { installation, watch } = assignment;
    const { routes } = watch;
    const changes = [
      null,
      { ...source, url: "https://private.example.org" },
      ...[
        { team: "backup" },
        { issuer: "https://other.cloudflareaccess.com" },
        { audience: "b".repeat(64) },
        { installation: { ...installation, account: "4".repeat(32) } },
        { installation: { ...installation, worker: "4".repeat(32) } },
        {
          installation: {
            ...installation,
            origin: "https://other.example.org",
          },
        },
        { watch: { ...watch, owner: reviewer } },
        { watch: { ...watch, slot: 2 } },
        {
          watch: {
            ...watch,
            routes: {
              ...routes,
              scope: { ...routes.scope, environment: "preview" },
            },
          },
        },
      ].map((patch) => ({
        ...source,
        assignment: { ...assignment, ...patch },
      })),
      ...[
        { scope: "studio/shop/preview" },
        { revoked: [human] },
        { revoked: [observer] },
        { observer: "service:alternate.access" },
        {
          policy: { ...policy, issuer: "https://another.cloudflareaccess.com" },
        },
        { policy: { ...policy, audience: "f".repeat(64) } },
        {
          expiries: rules.expiries.map((row) =>
            row.principal === human ? { ...row, expires: now } : row,
          ),
        },
        {
          policy: {
            ...policy,
            changeScope: { ...policy.changeScope, projectId: "other" },
          },
        },
        {
          policy: {
            ...policy,
            changeScope: { ...policy.changeScope, organizationId: "other" },
          },
        },
        {
          policy: {
            ...policy,
            members: policy.members.filter((member) => member.team !== "ops"),
          },
        },
        {
          policy: {
            ...policy,
            grants: policy.grants.map((g) =>
              g.team === "ops" ? { ...g, production: null } : g,
            ),
          },
        },
      ].map((patch) => ({
        ...source,
        registration: { ...registration, rules: { ...rules, ...patch } },
      })),
      { ...source, registration: { ...registration, serviceId: "other" } },
      {
        ...source,
        pulse: null,
        retest: null,
        registration: { ...registration, appliedAt: now + 1 },
      },
      {
        ...source,
        registration: {
          ...registration,
          target: { ...registration.target, generation: 43 },
        },
      },
      { ...source, retest: { ...source.retest, watch: { ...watch, slot: 2 } } },
      {
        ...source,
        pulse: {
          ...source.pulse,
          scope: { ...routes.scope, projectId: "other" },
        },
      },
    ];
    for (const change of changes) {
      for (const after of [false, true]) {
        let reads = 0;
        const denial = yield* Effect.flip(
          pull(() => (++reads === 1 && after ? source : change)),
        );
        expect(denial.status).toBe(403);
        expect(denial.body).toBeNull();
        expect(denial.headers.get("cache-control")).toBe("no-store");
        if (after) expect(reads).toBe(2);
      }
    }
    expect(notices).toEqual([]);
    expect(store.writes()).toBe(writes);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an invalid assertion, changed directory, expired session or clock rewind never reaches the sink", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { pull, source, now, clock, recipientToken, iat, notices } =
      yield* setup(db);
    for (const assertion of [
      "",
      "invalid",
      yield* recipientToken(reviewer, { iat }),
      yield* recipientToken(human, { iat, aud: ["c".repeat(64)] }),
      yield* recipientToken(human, {
        iat,
        iss: "https://foreign.cloudflareaccess.com",
      }),
      yield* recipientToken(human, { iat: iat + 60 }),
    ])
      expect((yield* Effect.flip(pull(undefined, assertion))).status).toBe(403);
    expect(
      (yield* Effect.flip(
        pull(undefined, undefined, clock, "https://other.example.org"),
      )).status,
    ).toBe(403);
    const exp = iat + 4;
    const assertion = yield* recipientToken(human, { iat, exp });
    for (const last of [exp * 1000, now - 1]) {
      const time = { ...clock, currentTimeMillisUnsafe: () => last };
      expect(
        (yield* Effect.flip(pull(undefined, assertion, time))).status,
      ).toBe(403);
    }
    const { registration } = source;
    const { rules } = registration;
    const expiries = rules.expiries.map((row) =>
      row.principal === human ? { ...row, expires: now + 1 } : row,
    );
    const expiring = {
      ...source,
      registration: { ...registration, rules: { ...rules, expiries } },
    };
    expect(
      (yield* Effect.flip(
        pull(() => expiring, assertion, {
          ...clock,
          currentTimeMillisUnsafe: () => now + 1,
        }),
      )).status,
    ).toBe(403);
    expect(
      (yield* Effect.flip(
        pull(() => {
          throw new Error("private retain error");
        }),
      )).status,
    ).toBe(403);
    let reads = 0;
    expect(
      (yield* Effect.flip(
        pull(() => {
          if (++reads === 2) source.registration.rules.revoked.push(human);
          return source;
        }),
      )).status,
    ).toBe(403);
    expect(notices).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "agent",
  "delegator",
  "pulse",
  "test",
  "at-application",
  "unrelated",
])("keep the serving observation independent and current (%s)", (mode) =>
  Effect.gen(function* () {
    using db = new Database();
    const { pull, source, now, notices } = yield* setup(db);
    const { registration } = source;
    const { rules, target, appliedAt } = registration;
    const nomination = {
      id: "nominated",
      agent:
        mode === "agent" || mode === "unrelated"
          ? observer
          : "service:other.access",
      delegator: mode === "delegator" ? observer : human,
      team: "ops",
      operation: mode === "unrelated" ? "other" : target.operation,
      plan: target.plan,
      generation: target.generation - 1,
      expires: now + 60_000,
    };
    const value = yield* Schema.decodeEffect(RenewalSource)({
      ...source,
      registration: {
        ...registration,
        rules: { ...rules, delegations: [nomination] },
      },
      pulse: {
        ...source.pulse,
        receivedAt: mode === "pulse" ? appliedAt - 1 : appliedAt,
      },
      retest: {
        ...source.retest,
        measuredAt: mode === "test" ? appliedAt - 1 : appliedAt,
      },
    });
    if (mode === "at-application" || mode === "unrelated") {
      yield* pull(() => value);
      expect(notices).toHaveLength(1);
      return;
    }
    expect((yield* Effect.flip(pull(() => value))).status).toBe(403);
    expect(notices).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("substituting an owner assertion during verification cannot authorise the original reviewer", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { source, clock, verify, token, recipientToken, iat } =
      yield* setup(db);
    const original = yield* recipientToken(reviewer, { iat });
    const request = new Request(source.assignment.installation.origin, {
      headers: { [header]: original },
    });
    let reads = 0;
    let delivered = false;
    const read = pullRenewalWarning(
      source.assignment,
      () => {
        if (++reads === 1) request.headers.set(header, token);
        return source;
      },
      (...args) =>
        verify(...args).pipe(
          Effect.tap(() =>
            Effect.sync(() => request.headers.set(header, original)),
          ),
        ),
      request,
      () => {
        delivered = true;
      },
    ).pipe(Effect.provideService(Clock.Clock, clock));
    expect((yield* Effect.flip(read)).status).toBe(403);
    expect(request.headers.get(header) === original).toBe(true);
    expect(reads).toBe(1);
    expect(delivered).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["abort", "substitute", "clock-change", "sink", "untracked"])(
  "the owner handoff refuses an invalid session or failed sink (%s)",
  (mode) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      using db = new Database();
      const { source, clock, verify, token, now } = yield* setup(
        db,
        mode === "untracked" ? "system" : "tracked",
      );
      const request = new Request(source.assignment.installation.origin, {
        headers: { [header]: token },
        signal: controller.signal,
      });
      const time = {
        ...clock,
        currentTimeMillisUnsafe: () => {
          if (mode === "clock-change") request.headers.delete(header);
          return now;
        },
      };
      let reads = 0;
      let delivered = false;
      const read = pullRenewalWarning(
        source.assignment,
        () => {
          if (++reads === 2) {
            if (mode === "abort") controller.abort();
            if (mode === "substitute") request.headers.delete(header);
          }
          return source;
        },
        verify,
        request,
        () => {
          delivered = true;
          if (mode === "sink") throw new Error("private sink error");
        },
      ).pipe(Effect.provideService(Clock.Clock, time));
      const refusal = yield* Effect.flip(read);
      expect(refusal.status).toBe(403);
      expect(refusal.body).toBeNull();
      expect(reads).toBe(mode === "untracked" ? 1 : 2);
      expect(delivered).toBe(mode === "sink");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);
