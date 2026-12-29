import { expect, test } from "bun:test";
import { ok } from "node:assert";
import { isDeepStrictEqual } from "node:util";

import {
  type Brand,
  Deferred,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";
import type { JWTPayload } from "jose";

import {
  claimFirstOwner,
  InvitationWatermark,
} from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import { atClaimDispatch, request } from "../../tests/first-owner-fixture.ts";
import {
  fresh,
  load,
  readReady,
  save,
} from "../../tests/provision-installation-fixture.ts";
import { handoff, install } from "../../tests/provision-owner-fixture.ts";
import { policy, sign } from "../../tests/site-fixture.ts";
import {
  enrolApprover,
  EnrolmentReceipt,
  type EnrolmentRegistration,
} from "./approver-enrolment.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Receipt = typeof EnrolmentReceipt.Type;
type Registration = typeof EnrolmentRegistration.Encoded;
export type EnrolmentContract = [
  Has<"ApproverNominationId", Receipt["nomination"]["id"]>,
  Has<"ApproverNominationTime", Receipt["nomination"]["openedAt"]>,
  Has<"ApproverSignIn", Receipt["authenticatedAt"]>,
  Has<"ApproverEnrolmentTime", Receipt["recordedAt"]>,
  Has<"PrincipalId", Receipt["nomination"]["nominee"]>,
  Has<"TrialEnvironmentScope", Receipt["nomination"]["scope"]>,
  Has<"TrialPolicyVersion", Receipt["nomination"]["policyVersion"]>,
];

type Database = ReturnType<typeof fresh>;
type Host = Parameters<typeof enrolApprover>[0];
const codec = Schema.fromJsonString(EnrolmentReceipt);
const encode = Schema.encodeOption(codec);
const decode = Schema.decodeOption(codec, { onExcessProperty: "error" });
const recorded = (db: Database) => {
  const row = db
    .query<{ data: string }, []>("SELECT data FROM enrolment WHERE id=1")
    .get();
  return row && Option.getOrThrow(decode(row.data));
};
const setup = Effect.fnUntraced(function* (db: Database) {
  const { original, now, clock, login, at } = yield* install(db);
  const { visitor: services, reader } = yield* handoff(db, original);
  const visitor = yield* Layer.build(services);
  expect(
    yield* claimFirstOwner(request(yield* login(1))).pipe(
      Effect.provideContext(visitor),
      at,
    ),
  ).toBe("claimed");
  const owner = readReady(db).control.invitation?.record;
  const plan = original.inventory.resources.project;
  ok(owner?.state === "claimed" && plan);
  db.run(
    "CREATE TABLE enrolment (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)",
  );
  const nominee = "user:check";
  const scope = "studio/laranja/production";
  const policyVersion = "policy-1";
  const id = "a".repeat(32);
  const changeScope = { organizationId: "studio", projectId: "laranja" };
  const registration: Registration = {
    nomination: {
      id,
      owner,
      scope,
      nominee,
      openedAt: now + 1,
      expires: (now + 120) * 1000,
      policyVersion,
    },
    project: { plan, scope },
    rules: {
      scope,
      policy: { ...policy, changeScope },
      observer: "service:observer.access",
      revoked: [],
      expiries: [{ principal: nominee, expires: (now + 90) * 1000 }],
      delegations: [],
    },
    policyVersion,
  };
  const hostFor = (db: Database, current = registration): Host => ({
    current: () => structuredClone(current),
    insertIfCurrent(expected, receipt, guard) {
      const live = load(db);
      if (
        !isDeepStrictEqual(current, expected) ||
        !isDeepStrictEqual(live.inventory, original.inventory) ||
        !isDeepStrictEqual(
          live.control.invitation?.record,
          expected.nomination.owner,
        ) ||
        recorded(db)
      )
        return false;
      const data = Option.getOrThrow(encode(receipt));
      const insert = db.prepare("INSERT OR IGNORE INTO enrolment VALUES(1,?)");
      return guard() && insert.run(data).changes === 1;
    },
    recorded: () => recorded(db),
  });
  const signIn = (claims: JWTPayload = {}, subject = "check") =>
    Effect.promise(() =>
      sign(subject, {
        email: "reviewer@example.org",
        email_verified: true,
        laranja_enrolment: id,
        identity_provider_id: owner.reservation.provider,
        auth_time: now + 2,
        iat: now + 3,
        exp: now + 600,
        ...claims,
      }),
    );
  const token = yield* signIn();
  const origin = "https://" + owner.reservation.target.host;
  const confirm = (jwt = token, headers: Record<string, string> = {}) =>
    new Request(origin + "/_enrol-approver", {
      method: "POST",
      headers: {
        Origin: origin,
        "Sec-Fetch-Site": "same-origin",
        "Cf-Access-Jwt-Assertion": jwt,
        "X-Laranja-Nomination": id,
        ...headers,
      },
    });
  yield* clock.setTime((now + 5) * 1000);
  const host = hostFor(db);
  const run = (input = confirm(), changes: Partial<Host> = {}) =>
    enrolApprover({ ...host, ...changes }, input).pipe(
      Effect.provideContext(visitor),
      at,
    );
  return {
    now,
    original,
    reader,
    visitor,
    clock,
    at,
    host,
    hostFor,
    registration,
    signIn,
    confirm,
    run,
  };
});

test("only one signed enrolment wins and a restarted operator cannot replay or replace it", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        now,
        original,
        reader,
        visitor,
        at,
        host,
        hostFor,
        registration,
        signIn,
        confirm,
      } = yield* setup(db);
      const gate = yield* Deferred.make<void>();
      const arrivals = yield* Ref.make(0);
      const together = InstallationReader.of({
        ...reader,
        read: (input) =>
          Effect.gen(function* () {
            if ((yield* Ref.updateAndGet(arrivals, (n) => n + 1)) === 2)
              yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(gate);
            return yield* reader.read(input);
          }),
      });
      const outcomes = yield* Effect.forEach(
        [confirm(), confirm()],
        (input) =>
          enrolApprover(host, input).pipe(
            Effect.provideService(InstallationReader, together),
            Effect.provideContext(visitor),
            at,
            Effect.match({
              onSuccess: (r) => r,
              onFailure: (error) => error.status,
            }),
          ),
        { concurrency: 2 },
      ).pipe(Effect.timeout("3 seconds"));
      expect(yield* Ref.get(arrivals)).toBe(2);
      const receipt = recorded(db);
      ok(receipt);
      expect(yield* Schema.encodeEffect(EnrolmentReceipt)(receipt)).toEqual({
        action: "EnrolApprover",
        nomination: registration.nomination,
        authenticatedAt: now + 2,
        recordedAt: now + 5,
      });
      expect(outcomes).toContainEqual(receipt);
      expect(outcomes).toContain(409);
      using restarted = db.reopen();
      const resumed = yield* Layer.build(
        (yield* handoff(restarted, original)).visitor,
      );

      for (const id of [registration.nomination.id, "b".repeat(32)]) {
        const current = hostFor(restarted, {
          ...registration,
          nomination: { ...registration.nomination, id },
        });
        const replay = enrolApprover(
          current,
          confirm(yield* signIn({ laranja_enrolment: id }), {
            "X-Laranja-Nomination": id,
          }),
        );
        expect(
          (yield* Effect.flip(replay.pipe(Effect.provideContext(resumed), at)))
            .status,
        ).toBe(409);
      }
      expect(recorded(restarted)).toEqual(receipt);
      expect(readReady(restarted).control.invitation?.record).toEqual(
        receipt.nomination.owner,
      );
    }).pipe(Effect.scoped),
  ));

test("a fresh human must explicitly confirm this nomination on this installation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, signIn, confirm, now, original, registration, hostFor } =
        yield* setup(db);
      const { rules } = registration;
      const anotherVerifier = hostFor(db, {
        ...registration,
        rules: {
          ...rules,
          policy: { ...rules.policy, verifiers: ["user:check", "user:reader"] },
          expiries: [
            ...rules.expiries,
            { principal: "user:reader", expires: (now + 90) * 1000 },
          ],
        },
      });
      expect(
        (yield* Effect.flip(
          run(confirm(yield* signIn({}, "reader")), anotherVerifier),
        )).status,
      ).toBe(403);
      for (const token of [
        yield* signIn({}, "owner"),
        yield* Effect.promise(() => sign("")),
        yield* signIn({ email: "OWNER@example.org" }),
        yield* signIn({ email_verified: false }),
        yield* signIn({ laranja_enrolment: "b".repeat(32) }),
        yield* signIn({ identity_provider_id: "other" }),
        yield* signIn({ auth_time: now + 1 }),
        yield* signIn({ auth_time: now + 4 }),
        yield* signIn({ aud: [policy.audience, "extra"] }),
        yield* signIn({ service_token_status: "active" }),
        "unverified",
      ])
        yield* Effect.flip(run(confirm(token)));
      for (const headers of [
        { "X-Laranja-Nomination": "b".repeat(32) },
        { "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://other.example.org" },
      ])
        expect(
          (yield* Effect.flip(run(confirm(undefined, headers)))).status,
        ).toBe(403);
      save(db, original);
      expect((yield* Effect.flip(run())).status).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("the operator must retain the exact claim, project, nomination and active independent grant", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { registration, run, hostFor, now } = yield* setup(db);
      const { rules, nomination, project } = registration;
      const change = (patch: Partial<Registration>) =>
        Effect.flip(run(undefined, hostFor(db, { ...registration, ...patch })));
      for (const patch of [
        { nominee: "user:owner" },
        { nominee: "service:bot.access" },
        { id: "bad" },
        { openedAt: now },
        { expires: (now + 5) * 1000 },
        { owner: { ...nomination.owner, boundAt: now - 1 } },
      ])
        yield* change({ nomination: { ...nomination, ...patch } });
      yield* change({ project: { ...project, plan: "b".repeat(64) } });
      yield* change({
        project: { ...project, scope: "studio/other/production" },
      });
      yield* change({ policyVersion: "policy-2" });
      for (const patch of [
        { revoked: [nomination.nominee] },
        { expiries: [] },
        { expiries: [...rules.expiries, ...rules.expiries] },
        { observer: nomination.nominee },
        { policy: { ...rules.policy, verifiers: [] } },
        {
          policy: {
            ...rules.policy,
            members: [
              ...policy.members,
              { principal: nomination.nominee, team: "prod" },
            ],
          },
        },
        { policy: { ...rules.policy, audience: "b".repeat(64) } },
      ])
        yield* change({ rules: { ...rules, ...patch } });
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("revocation and expiry during submission survive retry and time reversal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, host, registration, confirm, now, clock, visitor } =
        yield* setup(db);
      const moved = structuredClone(registration);
      expect(
        (yield* Effect.flip(
          run(undefined, {
            current: () => moved,
            insertIfCurrent(...args) {
              Object.assign(registration.rules, {
                revoked: [registration.nomination.nominee],
              });
              return host.insertIfCurrent(...args);
            },
          }),
        )).status,
      ).toBe(409);
      Object.assign(registration, moved);
      let dispatch = now + 5;
      const submission = enrolApprover(
        {
          ...host,
          insertIfCurrent(...args) {
            dispatch = now + 90;
            return host.insertIfCurrent(...args);
          },
        },
        confirm(),
      ).pipe(
        Effect.provideContext(visitor),
        atClaimDispatch(clock, now + 5, () => dispatch),
      );
      expect((yield* Effect.flip(submission)).status).toBe(409);
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 90),
      );
      expect((yield* Effect.flip(run())).status).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("the original signed session must still be valid after inspecting the installation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, host, reader, visitor, at, clock, signIn, confirm } =
        yield* setup(db);
      const delayed = InstallationReader.of({
        ...reader,
        read: (input) =>
          reader
            .read(input)
            .pipe(Effect.tap(() => clock.setTime((now + 60) * 1000))),
      });
      const attempt = enrolApprover(
        host,
        confirm(yield* signIn({ exp: now + 60 })),
      ).pipe(
        Effect.provideService(InstallationReader, delayed),
        Effect.provideContext(visitor),
        at,
      );
      expect((yield* Effect.flip(attempt)).status).toBe(409);
      expect(recorded(db)).toBeNull();
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 60),
      );
    }).pipe(Effect.scoped),
  ));

test("grant and nomination expiry are exclusive and authentication ages out independently", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { now, registration, hostFor, run, clock } = yield* setup(db);
      const { rules, nomination } = registration;
      const renewed = {
        ...rules,
        expiries: [
          { principal: nomination.nominee, expires: (now + 600) * 1000 },
        ],
      };
      yield* clock.setTime((now + 90) * 1000);
      expect((yield* Effect.flip(run())).status).toBe(409);
      yield* clock.setTime((now + 120) * 1000);
      expect(
        (yield* Effect.flip(
          run(undefined, hostFor(db, { ...registration, rules: renewed })),
        )).status,
      ).toBe(409);
      yield* clock.setTime((now + 302) * 1000);
      const longer = hostFor(db, {
        ...registration,
        rules: renewed,
        nomination: { ...nomination, expires: (now + 600) * 1000 },
      });
      expect((yield* Effect.flip(run(undefined, longer))).status).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("a missing acknowledgement needs independent operator readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, now } = yield* setup(db);
      expect(
        (yield* Effect.flip(run(undefined, { recorded: () => null }))).status,
      ).toBe(503);
      const receipt = recorded(db);
      ok(receipt);
      expect((yield* Effect.flip(run())).status).toBe(409);
      expect(recorded(db)).toEqual(receipt);
      expect(
        Option.isNone(
          Schema.decodeOption(EnrolmentReceipt)({
            ...receipt,
            authenticatedAt: now,
          }),
        ),
      ).toBe(true);
    }).pipe(Effect.scoped),
  ));
