import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { owner, r42, signed, storage } from "./incident-fixture.ts";
import { rebuildSignedIncident, Subject } from "./incident-journal.ts";
import {
  Inbox,
  IncidentNotice,
  readIncidentNotice,
} from "./incident-notice.ts";
import { agent, human, observer, runner } from "./signed-fixture.ts";

type Has<Name extends string, T extends Brand.Brand<Name>> = T;
export type Contract = [
  Has<"CoordinatorIncidentId", typeof IncidentNotice.Type.id>,
  Has<"DiagnosticTimestamp", typeof IncidentNotice.Type.firstAt>,
  Has<"TeamId", typeof Inbox.Type.team>,
  Has<"PrincipalId", typeof Inbox.Type.recipient>,
];
const setup = Effect.fnUntraced(function* (
  db: Database,
  middle?: "observer" | "issuer" | "audience" | "original",
) {
  const {
    store,
    submit,
    registration,
    recipientToken,
    verify,
    clock,
    now,
    report,
    replacement,
    successor,
    transfers,
  } = yield* signed(db);
  expect(
    yield* submit(store, undefined, {
      ...report,
      sample: { ...report.sample, at: now - 10_000 },
    }),
  ).toBe("recorded");
  if (middle) {
    const { rules } = registration;
    const changed =
      middle === "observer"
        ? {
            rules: {
              ...rules,
              observer: replacement,
              expiries: [
                ...rules.expiries,
                { principal: replacement, expires: now + 60_000 },
              ],
            },
            token: successor,
          }
        : undefined;
    const transfer =
      middle === "issuer"
        ? transfers[0]
        : middle === "audience"
          ? transfers[1]
          : undefined;
    const updated = changed?.rules ?? {
      ...rules,
      policy: { ...rules.policy, ...transfer?.policy },
    };
    const sample = { ...report.sample, id: hash("middle") };
    expect(
      yield* submit(
        store,
        () => ({ ...registration, rules: updated }),
        { ...report, sample },
        changed?.token ?? transfer?.token,
      ),
    ).toBe("recorded");
  }
  const restarted = {
    ...report,
    sample: {
      ...report.sample,
      id: hash("restart"),
      at: now,
      signal: {
        kind: "termination",
        reason: "Error",
        restarts: 4,
        exitCode: 1,
      },
    },
  };
  expect(yield* submit(store, undefined, restarted)).toBe("recorded");
  const summary = rebuildSignedIncident(
    store,
    owner,
    yield* Schema.decodeEffect(Subject)(r42),
  );
  if (typeof summary === "string")
    return yield* Effect.die("expected authenticated incident");
  const { id } = summary;
  const team = "support";
  const rules = {
    ...registration.rules,
    expiries: [
      ...registration.rules.expiries,
      { principal: agent, expires: now + 60_000 },
    ],
    policy: {
      ...registration.rules.policy,
      members: [
        { team, principal: human },
        { team, principal: agent },
        { team, principal: runner },
      ],
      grants: [{ team, production: "Viewer", preview: null }],
    },
  } satisfies typeof Inbox.Encoded.registration.rules;
  const inbox = {
    id,
    team,
    recipient: human,
    registration: { ...registration, rules },
  };
  const read = (
    recipient: string,
    resolve: () => unknown,
    source = store,
    time: Clock.Clock = clock,
  ) =>
    recipientToken(recipient).pipe(
      Effect.flatMap((token) =>
        readIncidentNotice(
          source,
          owner,
          resolve,
          verify,
          new Request("https://coordinator.example.org", {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
        ),
      ),
      Effect.provideService(Clock.Clock, time),
    );
  return { read, inbox, rules, team, store, now, clock, verify };
});

test("signed human and agent hand off the same redacted incident through a restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { read, inbox, store, now } = yield* setup(db);
      const writes = store.writes();
      const notice = yield* read(human, () => inbox);
      expect(notice.count).toBe(2);
      expect(String(notice.scope.operation)).toBe(r42.scope.operation);
      const codec = Schema.fromJsonString(IncidentNotice);
      const encoded = yield* Schema.encodeEffect(codec)(notice);
      expect(yield* Schema.decodeEffect(codec)(encoded)).toEqual(notice);
      for (const hidden of [
        "reporter",
        observer,
        "Viewer",
        human,
        "status",
        "signal",
        "token",
        "action",
        "team",
      ])
        expect(encoded).not.toContain(hidden);
      expect(
        yield* read(runner, () => ({ ...inbox, recipient: runner })),
      ).toEqual(notice);
      expect(store.writes()).toBe(writes);
      store.transactionSync(() => {
        store.kv.put("applied", {
          ...inbox.registration.target,
          operation: "deploy-r43",
          generation: 43,
        });
        store.kv.put("appliedAt", now);
      });
      using restarted = Database.deserialize(db.serialize());
      const reopened = storage(restarted);
      expect(
        yield* read(agent, () => ({ ...inbox, recipient: agent }), reopened),
      ).toEqual(notice);
      expect(yield* read(human, () => inbox, reopened)).toEqual(notice);
      expect(reopened.writes()).toBe(0);
    }).pipe(Effect.scoped),
  ));

test("fail closed before returning evidence when grants, attribution or the private destination change", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { read, inbox, rules, store, team, now } = yield* setup(db);
      const { registration } = inbox;
      const { policy } = rules;
      const writes = store.writes();
      const deny = (resolve: () => unknown) =>
        Effect.gen(function* () {
          const failure = yield* Effect.flip(read(human, resolve));
          if (!(failure instanceof Response)) return yield* failure;
          expect(failure.status).toBe(403);
          expect(failure.body).toBeNull();
          expect(failure.headers.get("Cache-Control")).toBe("no-store");
        });
      for (const change of [
        { recipient: agent },
        { recipient: observer },
        { team: "elsewhere" },
        { id: hash("other") },
        { address: "injected" },
        { registration: { ...registration, serviceId: "other" } },
        {
          registration: {
            ...registration,
            target: { ...registration.target, generation: 41 },
          },
        },
        ...[
          { revoked: [human] },
          {
            expiries: rules.expiries.map((x) =>
              x.principal === human ? { ...x, expires: now } : x,
            ),
          },
          {
            delegations: [
              {
                id: "nominated",
                agent: observer,
                delegator: human,
                team,
                operation: registration.target.operation,
                generation: 41,
                plan: registration.target.plan,
                expires: now + 60_000,
              },
            ],
          },
          { revoked: [observer] },
          { expiries: rules.expiries.map((x) => ({ ...x, expires: now })) },
          {
            policy: {
              ...policy,
              changeScope: { organizationId: "other", projectId: "shop" },
            },
          },
          {
            policy: {
              ...policy,
              grants: [{ team, preview: "Admin", production: null }],
            },
          },
          {
            policy: {
              ...policy,
              grants: [{ team: "other", production: "Viewer", preview: null }],
              members: [...policy.members, { team: "other", principal: human }],
            },
          },
        ].map((patch) => ({
          registration: { ...registration, rules: { ...rules, ...patch } },
        })),
      ]) {
        yield* deny(() => ({ ...inbox, ...change }));
        let reads = 0;
        yield* deny(() => (++reads === 1 ? inbox : { ...inbox, ...change }));
        expect(reads).toBe(2);
      }
      expect(store.writes()).toBe(writes);
    }).pipe(Effect.scoped),
  ));

test("check the signed source of the middle measurement after restart even when samples arrive out of order", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const kind of [
        "original",
        "observer",
        "issuer",
        "audience",
      ] as const) {
        using db = new Database();
        const { inbox, now, read } = yield* setup(db, kind);
        using restarted = Database.deserialize(db.serialize());
        const reopened = storage(restarted);
        const result = read(human, () => inbox, reopened);
        if (kind === "original") {
          const notice = yield* result;
          expect(notice.count).toBe(3);
          expect(Number(notice.firstAt)).toBe(now - 30_000);
          expect(Number(notice.latestAt)).toBe(now);
        } else {
          const failure = yield* Effect.flip(result);
          if (!(failure instanceof Response)) return yield* failure;
          expect(failure.status).toBe(403);
        }
        expect(reopened.writes()).toBe(0);
      }
    }).pipe(Effect.scoped),
  ));

test("the signed session must still be valid inside the last read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { inbox, read, store, clock, now } = yield* setup(db);
      const exp = (Math.floor(now / 1000) + 3600) * 1000;
      const at = (ms: number) =>
        read(human, () => inbox, store, {
          ...clock,
          currentTimeMillisUnsafe: () => (db.inTransaction ? ms : now),
        });
      expect((yield* at(exp - 1)).count).toBe(2);
      const failure = yield* Effect.flip(at(exp));
      if (!(failure instanceof Response)) return yield* failure;
      expect(failure.status).toBe(403);
    }).pipe(Effect.scoped),
  ));

test("invalid identity, unavailable assignments and unreadable journals disclose the same refusal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { inbox, read, store, clock, now, verify } = yield* setup(db);
      const writes = store.writes();
      const fail = (): never => {
        throw new Error("unavailable");
      };
      const current = () => inbox;
      const { rules } = inbox.registration;
      const { policy } = rules;
      const privileged = {
        ...policy,
        members: [...policy.members, { team: inbox.team, principal: observer }],
      };
      for (const attempt of [
        readIncidentNotice(
          store,
          owner,
          current,
          verify,
          new Request("https://coordinator.example.org"),
        ),
        read(human, fail),
        read(human, () => (db.inTransaction ? fail() : inbox)),
        read(human, current, { ...store, kv: { ...store.kv, get: fail } }),
        read(human, current, {
          ...store,
          kv: { ...store.kv, get: () => ({}) },
        }),
        read(human, current, store, {
          ...clock,
          currentTimeMillisUnsafe: () => now - 1,
        }),
        read(human, () => ({
          ...inbox,
          registration: {
            ...inbox.registration,
            rules: { ...rules, policy: privileged },
          },
        })),
      ]) {
        const failure = yield* Effect.flip(attempt);
        if (!(failure instanceof Response)) return yield* failure;
        expect(failure.status).toBe(403);
        expect(failure.headers.get("Cache-Control")).toBe("no-store");
        expect(failure.body).toBeNull();
      }
      expect(store.writes()).toBe(writes);
    }).pipe(Effect.scoped),
  ));
