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
import { agent, human, observer } from "./signed-fixture.ts";

type Has<Name extends string, T extends Brand.Brand<Name>> = T;
export type Contract = [
  Has<"CoordinatorIncidentId", typeof IncidentNotice.Type.id>,
  Has<"DiagnosticTimestamp", typeof IncidentNotice.Type.firstAt>,
  Has<"TeamId", typeof Inbox.Type.team>,
  Has<"PrincipalId", typeof Inbox.Type.recipient>,
];
const setup = Effect.fnUntraced(function* (db: Database) {
  const {
    store,
    submit,
    registration,
    recipientToken,
    verify,
    clock,
    now,
    report,
  } = yield* signed(db);
  expect(yield* submit(store)).toBe("recorded");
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
  const read = (recipient: string, resolve: () => unknown, source = store) =>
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
        ).pipe(Effect.provideService(Clock.Clock, clock)),
      ),
    );
  return { read, inbox, rules, team, store, now };
});

test("signed human and agent hand off the same redacted incident through a restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { read, inbox, store } = yield* setup(db);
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
      using restarted = Database.deserialize(db.serialize());
      const reopened = storage(restarted);
      expect(
        yield* read(agent, () => ({ ...inbox, recipient: agent }), reopened),
      ).toEqual(notice);
      expect(yield* read(human, () => inbox, reopened)).toEqual(notice);
      expect(store.writes()).toBe(writes);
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
