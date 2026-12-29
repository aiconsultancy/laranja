import { expect, test } from "bun:test";
import { ok, strictEqual } from "node:assert";

import {
  type Brand,
  Deferred,
  Effect,
  Layer,
  Option,
  Ref,
  Schema,
} from "effect";

import { InvitationWatermark } from "../../src/hosts/first-owner.ts";
import { InstallationReader } from "../../src/hosts/installation.ts";
import { VerificationPin } from "../../src/hosts/verify-installation.ts";
import { atClaimDispatch } from "../../tests/first-owner-fixture.ts";
import {
  fresh,
  readReady,
  save,
} from "../../tests/provision-installation-fixture.ts";
import { handoff } from "../../tests/provision-owner-fixture.ts";
import { authorize, policy, sign } from "../../tests/site-fixture.ts";
import { setup } from "./approver-enrolment-fixture.ts";
import {
  ApproverNomination,
  enrolApprover,
  nominationDigest,
  EnrolmentReceipt,
  type EnrolmentRegistration,
} from "./approver-enrolment.ts";
import { request } from "./fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Receipt = typeof EnrolmentReceipt.Type;
type Registration = typeof EnrolmentRegistration.Encoded;
export type EnrolmentContract = [
  Has<
    "ApproverNominationDigest",
    Effect.Success<ReturnType<typeof nominationDigest>>
  >,
  Has<"ApproverNominationId", Receipt["nomination"]["id"]>,
  Has<"ApproverNominationExpiry", Receipt["nomination"]["expires"]>,
  Has<"ApproverNominationTime", Receipt["nomination"]["openedAt"]>,
  Has<"ApproverSignIn", Receipt["authenticatedAt"]>,
  Has<"ApproverEnrolmentTime", Receipt["recordedAt"]>,
  Has<"PrincipalId", Receipt["nomination"]["nominee"]>,
  Has<"TrialEnvironmentScope", Receipt["nomination"]["scope"]>,
  Has<"TrialPolicyVersion", Receipt["nomination"]["policyVersion"]>,
];

test("the signed nomination matches an independent fixed digest", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const nomination = yield* Schema.decodeEffect(ApproverNomination)({
        // Deliberately vary both outer and nested input field order.
        owner: {
          state: "claimed",
          reservation: {
            target: {
              host: "deploy.example.org",
              owner: "owner@example.org",
              version: "v1.2.3",
              account: "a".repeat(32),
            },
            plan: "b".repeat(64),
            issuer: "https://test.cloudflareaccess.com",
            audience: "a".repeat(64),
            provider: "example-idp",
            ownerPrincipal: "user:owner",
            openedAt: 1799999940,
            expiresAt: 1800000060,
          },
          authenticatedAt: 1799999999,
          boundAt: 1800000000,
        },
        scope: "studio/laranja/production",
        id: "a".repeat(32),
        nominee: "user:check",
        openedAt: 1800000001,
        expires: 1800000120000,
        policyVersion: "policy-1",
      });
      strictEqual(
        yield* nominationDigest(nomination),
        "338d9fd034367a2cfea97d3ae79c62aef492382f3e92ebeb9af22f695a7c10f2",
      );
    }),
  ));

test("only one signed enrolment wins and the supervisor rejects replay and replacement after reopening SQLite", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        recorded,
        now,
        original,
        visitor,
        at,
        host,
        hostFor,
        registration,
        signIn,
        confirm,
      } = yield* setup(db);
      const retained = structuredClone(registration);
      const gate = yield* Deferred.make<void>();
      const arrivals = yield* Ref.make(0);
      const together: typeof host = {
        ...host,
        exclusive: (effect) =>
          Effect.gen(function* () {
            if ((yield* Ref.updateAndGet(arrivals, (n) => n + 1)) === 2)
              yield* Deferred.succeed(gate, undefined);
            yield* Deferred.await(gate);
            return yield* host.exclusive(effect);
          }),
      };
      const outcomes = yield* Effect.forEach(
        [confirm(), confirm()],
        (input) =>
          enrolApprover(together, input).pipe(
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
      const restart = yield* handoff(restarted, original);
      const resumed = yield* Layer.build(restart.visitor);

      for (const id of [registration.nomination.id, "b".repeat(32)]) {
        const nomination = { ...registration.nomination, id };
        const current = hostFor(
          restarted,
          { ...registration, nomination },
          restart.receipts,
        );
        const replay = enrolApprover(
          current,
          confirm(yield* signIn({}, "check", nomination), {
            "X-Laranja-Nomination": id,
          }),
        );
        expect(
          (yield* Effect.flip(replay.pipe(Effect.provideContext(resumed), at)))
            .status,
        ).toBe(409);
      }
      const recovery = hostFor(restarted, retained, restart.receipts);
      expect(recovery.recorded()).toEqual(receipt);
      const replaced = hostFor(
        restarted,
        {
          ...retained,
          nomination: { ...retained.nomination, id: "c".repeat(32) },
        },
        restart.receipts,
      );
      expect(replaced.recorded).toThrow();
      expect(readReady(restarted).control.invitation?.record).toEqual(
        receipt.nomination.owner,
      );
      const saved = readReady(restarted);
      save(restarted, {
        ...saved,
        control: { ...saved.control, application: null },
      });
      expect(recovery.recorded).toThrow();
    }).pipe(Effect.scoped),
  ));

test("a fresh human must explicitly confirm this nomination on this installation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        recorded,
        run,
        signIn,
        confirm,
        now,
        pending,
        registration,
        hostFor,
      } = yield* setup(db);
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
        yield* signIn({ laranja_enrolment: "b".repeat(64) }),
        yield* signIn({ identity_provider_id: "other" }),
        yield* signIn({ auth_time: now + 4 }),
        yield* signIn({ aud: [policy.audience, "extra"] }),
        yield* signIn({ service_token_status: "active" }),
        "unverified",
      ])
        expect((yield* Effect.flip(run(confirm(token)))).status).toBe(403);
      expect(
        (yield* Effect.flip(
          run(confirm(yield* signIn({ auth_time: now + 1 }))),
        )).status,
      ).toBe(409);
      for (const headers of [
        { "X-Laranja-Nomination": "b".repeat(32) },
        { "Sec-Fetch-Site": "cross-site" },
        { Origin: "https://other.example.org" },
      ])
        expect(
          (yield* Effect.flip(run(confirm(undefined, headers)))).status,
        ).toBe(403);
      const valid = confirm();
      const unexpected = () => Effect.die("unexpected verification");
      for (const invalid of [
        new Request(valid, { method: "GET" }),
        new Request(valid, { method: "POST", body: "ignored" }),
        new Request(valid.url + "/other", {
          method: "POST",
          headers: valid.headers,
        }),
        confirm("first,second"),
      ])
        expect(
          (yield* Effect.flip(run(invalid, { verify: unexpected }))).status,
        ).toBe(403);
      save(db, pending);
      expect((yield* Effect.flip(run())).status).toBe(503);
      expect(() => recorded(db)).toThrow();
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("the operator must retain the exact claim, project, nomination and active independent grant", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { recorded, registration, run, hostFor, now, signIn, confirm } =
        yield* setup(db);
      const { rules, nomination, project } = registration;
      const change = (patch: Partial<Registration>, status = 403) =>
        Effect.flip(
          run(undefined, hostFor(db, { ...registration, ...patch })),
        ).pipe(Effect.map((error) => expect(error.status).toBe(status)));
      for (const patch of [
        { nominee: "user:owner" },
        { nominee: "service:bot.access" },
        { id: "bad" },
        { expires: now + 120 },
        { openedAt: now },
      ])
        yield* change({ nomination: { ...nomination, ...patch } }, 409);
      // The signed digest binds the contents even if the ID is wrongly reused.
      yield* change({
        nomination: { ...nomination, expires: (now + 250) * 1000 },
      });
      yield* change({
        nomination: {
          ...nomination,
          owner: { ...nomination.owner, boundAt: now - 1 },
        },
      });
      const altered = {
        ...nomination,
        owner: { ...nomination.owner, boundAt: now - 1 },
      };
      const signed = confirm(yield* signIn({}, "check", altered));
      expect(
        (yield* Effect.flip(
          run(signed, hostFor(db, { ...registration, nomination: altered })),
        )).status,
      ).toBe(409);
      yield* change({ project: { ...project, plan: "b".repeat(64) } });
      yield* change({
        project: { ...project, scope: "studio/other/production" },
      });
      yield* change({ policyVersion: "policy-2" });
      for (const patch of [
        { revoked: [nomination.nominee] },
        { expiries: [] },
        { expiries: [...rules.expiries, ...rules.expiries] },
      ])
        yield* change({ rules: { ...rules, ...patch } }, 409);
      const { operation, generation, plan } = request;
      const delegation = {
        operation,
        generation,
        plan,
        id: "test",
        team: "review",
        agent: "service:bot.access",
        delegator: nomination.nominee,
        expires: (now + 90) * 1000,
      };
      for (const patch of [
        { observer: nomination.nominee },
        { policy: { ...rules.policy, runner: nomination.nominee } },
        { delegations: [delegation] },
        {
          delegations: [
            {
              ...delegation,
              agent: nomination.nominee,
              delegator: "user:reader",
            },
          ],
        },
        {
          rollbackRecovery: {
            target: { operation, generation, plan, scope: rules.scope },
            successor: nomination.nominee,
            expires: delegation.expires,
          },
        },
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

test("even a consistently signed registration cannot substitute the protected Platform scope", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { registration, signIn, confirm, run, hostFor } = yield* setup(db);
      for (const changeScope of [
        { organizationId: "studio", projectId: "other" },
        { organizationId: "other", projectId: "laranja" },
      ]) {
        const scope = [
          changeScope.organizationId,
          changeScope.projectId,
          "production",
        ].join("/");
        const nomination = { ...registration.nomination, scope };
        const { rules, project } = registration;
        const changed = hostFor(db, {
          ...registration,
          nomination,
          project: { ...project, scope },
          rules: { ...rules, scope, policy: { ...rules.policy, changeScope } },
        });
        const signed = confirm(yield* signIn({}, "check", nomination));
        expect((yield* Effect.flip(run(signed, changed))).status).toBe(409);
        expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("the verified Platform pin must cover this installation and survive the final lock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { host, run } = yield* setup(db);
      const pin = yield* Schema.decodeUnknownEffect(VerificationPin)(
        host.platformPin(),
      );
      const { platform, ...legacy } = pin;
      ok(platform);
      const other = {
        ...pin,
        platform: { ...platform, scope: "other/laranja/production" },
      };
      for (const changed of [
        legacy,
        other,
        { ...pin, release: { ...pin.release, plan: "b".repeat(64) } },
        { ...pin, release: { ...pin.release, host: "other.example.org" } },
      ]) {
        expect(
          (yield* Effect.flip(run(undefined, { platformPin: () => changed })))
            .status,
        ).toBe(409);
      }
      for (const changed of [other, { ...pin, epoch: pin.epoch + 1 }]) {
        let locked = false;
        const result = run(undefined, {
          platformPin() {
            locked = db.inTransaction;
            return locked ? changed : pin;
          },
        });
        expect((yield* Effect.flip(result)).status).toBe(409);
        expect(locked).toBe(true);
        expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a matching foreign receipt and retained nomination cannot replace the verified Platform on restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { original, registration, hostFor, run } = yield* setup(db);
      const retained = structuredClone(registration);
      yield* run();
      const scope = "other/laranja/production";
      db.run(
        "UPDATE enrolment SET data=json_set(data,'$.nomination.scope',?)",
        [scope],
      );
      using restarted = db.reopen();
      const restart = yield* handoff(restarted, original);
      const recovery = hostFor(
        restarted,
        {
          ...retained,
          nomination: { ...retained.nomination, scope },
        },
        restart.receipts,
      );
      expect(recovery.recorded).toThrow();
      expect(restarted.query("SELECT id FROM quarantine").get()).toBeTruthy();
      expect(hostFor(restarted, retained, restart.receipts).recorded).toThrow();
    }).pipe(Effect.scoped),
  ));

test("revocation and expiry during submission survive retry and time reversal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        recorded,
        run,
        host,
        registration,
        confirm,
        now,
        clock,
        visitor,
      } = yield* setup(db);
      const moved = structuredClone(registration);
      expect(
        (yield* Effect.flip(
          run(undefined, {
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
      const {
        recorded,
        now,
        host,
        reader,
        visitor,
        at,
        clock,
        signIn,
        confirm,
      } = yield* setup(db);
      const delayed = InstallationReader.of({
        ...reader,
        read: (input) =>
          reader
            .read(input)
            .pipe(Effect.tap(() => clock.setTime((now + 15) * 1000))),
      });
      const attempt = enrolApprover(
        host,
        confirm(yield* signIn({ nbf: now + 5, exp: now + 15 })),
      ).pipe(
        Effect.provideService(InstallationReader, delayed),
        Effect.provideContext(visitor),
        at,
      );
      expect((yield* Effect.flip(attempt)).status).toBe(409);
      expect(recorded(db)).toBeNull();
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 15),
      );
    }).pipe(Effect.scoped),
  ));

test("grant and nomination expiry are exclusive and authentication ages out independently", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        recorded,
        now,
        registration,
        hostFor,
        run,
        clock,
        signIn,
        confirm,
      } = yield* setup(db);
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
      const extended = { ...nomination, expires: (now + 600) * 1000 };
      const longer = hostFor(db, {
        ...registration,
        rules: renewed,
        nomination: extended,
      });
      expect(
        (yield* Effect.flip(
          run(confirm(yield* signIn({}, "check", extended)), longer),
        )).status,
      ).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("a missing acknowledgement needs independent operator readback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { hostFor, registration, run, now } = yield* setup(db);
      const recovery = hostFor(db, structuredClone(registration));
      expect(
        (yield* Effect.flip(run(undefined, { readback: () => null }))).status,
      ).toBe(503);
      const receipt = yield* Schema.decodeUnknownEffect(EnrolmentReceipt)(
        recovery.recorded(),
      );
      expect((yield* Effect.flip(run())).status).toBe(409);
      expect(recovery.recorded()).toEqual(receipt);
      const changed = "d".repeat(32);
      Object.assign(registration.nomination, { id: changed });
      expect(recovery.recorded()).toEqual(receipt);
      db.run("UPDATE enrolment SET data=json_set(data,'$.nomination.id',?)", [
        changed,
      ]);
      expect(recovery.recorded).toThrow();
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

test("the first verified expiry advances operator time before a clock reversal", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { recorded, now, clock, run, confirm, signIn } = yield* setup(db);
      const token = yield* signIn({ exp: now + 60 });
      yield* clock.setTime((now + 62) * 1000);
      for (const invalid of [
        "unverified",
        token + "a",
        yield* signIn({ exp: now + 60, aud: ["other"] }),
        yield* signIn({ nbf: now + 100, aud: ["other"] }),
        yield* signIn({ exp: now + 60, iss: "https://other.invalid" }),
        yield* signIn({ nbf: now + 100, iss: "https://other.invalid" }),
        yield* signIn({ exp: now + 60, sub: "" }),
        yield* signIn({ exp: now + 63, iat: now + 63 }),
        yield* signIn({ exp: now + 63, nbf: now + 63 }),
      ]) {
        expect((yield* Effect.flip(run(confirm(invalid)))).status).toBe(403);
      }
      expect(
        (yield* Effect.flip(run(confirm(token), { verify: authorize }))).status,
      ).toBe(403);
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now),
      );
      expect((yield* Effect.flip(run(confirm(token)))).status).toBe(403);
      expect(readReady(db).control.invitation?.greatestSecond).toBe(
        InvitationWatermark.make(now + 62),
      );
      yield* clock.setTime((now + 5) * 1000);
      expect((yield* Effect.flip(run(confirm(token)))).status).toBe(409);
      expect(recorded(db)).toBeNull();
    }).pipe(Effect.scoped),
  ));

test("quarantine during the final guard rolls back the insert and blocks recovery", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { recorded, host, run } = yield* setup(db);
      const attempted = run(undefined, {
        platformPin() {
          if (db.inTransaction) db.run("INSERT INTO quarantine VALUES(1)");
          return host.platformPin();
        },
      });
      expect((yield* Effect.flip(attempted)).status).toBe(503);
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
      expect(host.recorded).toThrow();
      using restart = db.reopen();
      expect(() => recorded(restart)).toThrow();
    }).pipe(Effect.scoped),
  ));

test("an invalid receipt writer response leaves dispatch frozen after restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const mode of [
        "skipped",
        "repeated",
        "malformed",
        "false-after-pass",
        "guard-only",
        "before-lock",
      ]) {
        using db = fresh();
        const { run, at, original, host, hostFor, confirm } = yield* setup(db);
        const guards: boolean[] = [];
        let guard = () => false;
        const writer: Pick<
          Parameters<typeof enrolApprover>[0],
          "prepareReceipt" | "insertIfCurrent"
        > = {
          prepareReceipt(receipt, check, confirm) {
            guard = check;
            host.prepareReceipt(receipt, check, confirm);
          },
          insertIfCurrent(receipt) {
            if (mode === "skipped") return true;
            const passed = guard();
            guards.push(passed);
            if (mode === "before-lock") return host.insertIfCurrent(receipt);
            if (mode === "repeated") guards.push(guard());
            return mode !== "false-after-pass" && passed;
          },
        };
        if (mode === "malformed")
          Object.assign(writer, { insertIfCurrent: () => "accepted" });
        expect((yield* Effect.flip(run(undefined, writer))).status).toBe(503);
        if (mode === "skipped" || mode === "malformed")
          expect(guards).toEqual([]);
        else
          expect(guards).toEqual(mode === "repeated" ? [true, false] : [true]);
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(() => readReady(restarted)).toThrow();
        if (mode === "guard-only") {
          const resumed = yield* handoff(restarted, original);
          const retry = enrolApprover(
            hostFor(restarted, undefined, resumed.receipts),
            confirm(),
          ).pipe(
            Effect.provideContext(yield* Layer.build(resumed.visitor)),
            at,
          );
          expect((yield* Effect.flip(retry)).status).toBe(503);
        }
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a redirected or substituted insert cannot restore enrolment readiness", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const redirected of [true, false]) {
        using db = fresh();
        const { run, host, recorded } = yield* setup(db);
        // The INSERT reports one changed row even if it went elsewhere.
        if (redirected) {
          db.run("CREATE TABLE elsewhere AS SELECT * FROM enrolment");
          db.run(`CREATE TRIGGER redirect AFTER INSERT ON enrolment BEGIN
            INSERT INTO elsewhere VALUES(NEW.id, NEW.data);
            DELETE FROM enrolment;
          END`);
        }
        const attempt = run(undefined, {
          insertIfCurrent(receipt) {
            const actual = redirected
              ? receipt
              : EnrolmentReceipt.make({
                  ...receipt,
                  authenticatedAt: EnrolmentReceipt.fields.authenticatedAt.make(
                    receipt.authenticatedAt + 1,
                  ),
                });
            return host.insertIfCurrent(actual);
          },
        });
        expect((yield* Effect.flip(attempt)).status).toBe(503);
        using restarted = db.reopen();
        expect(
          restarted.query("SELECT ready FROM dispatch_ready").get(),
        ).toEqual({ ready: 0 });
        expect(() => readReady(restarted)).toThrow();
        expect(() => recorded(restarted)).toThrow();
        expect(restarted.query("SELECT id FROM enrolment").get()).toBeNull();
        if (redirected)
          expect(restarted.query("SELECT id FROM elsewhere").get()).toBeNull();
      }
    }).pipe(Effect.scoped),
  ));

test("a lost commit reply cannot confirm enrolment", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { host, run, hostFor, original } = yield* setup(db);
      const lost = run(undefined, {
        insertIfCurrent(...args) {
          ok(host.insertIfCurrent(...args));
          throw new Error("lost reply");
        },
      });
      expect((yield* Effect.flip(lost)).status).toBe(503);
      // A separate admitted journal with the exact current snapshot
      // has no authority to report an empty slot after a lost reply.
      using other = fresh();
      save(other, readReady(db));
      other.run("UPDATE dispatch_ready SET seeded=1");
      other.run(
        "CREATE TABLE enrolment (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)",
      );
      expect(readReady(other)).toEqual(readReady(db));
      expect(hostFor(other).recorded).toThrow();
      const foreign = yield* handoff(other, original);
      expect(hostFor(other, undefined, foreign.receipts).recorded).toThrow();
      expect(hostFor(db, undefined, foreign.receipts).recorded).toThrow();
      ok(host.recorded());
      expect((yield* Effect.flip(run())).status).toBe(409);
      db.run("UPDATE dispatch_ready SET ready=0");
      expect(host.recorded).toThrow();
    }).pipe(Effect.scoped),
  ));

test("receipt recovery requires the entire last eligible second and a retained clock", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const {
        recorded,
        original,
        at,
        now,
        clock,
        run,
        registration,
        hostFor,
        confirm,
        signIn,
      } = yield* setup(db);
      const expires = (now + 90) * 1000;
      const nomination = { ...registration.nomination, expires };
      yield* clock.setTime((now + 89) * 1000);
      const receipt = yield* run(
        confirm(yield* signIn({}, "check", nomination)),
        hostFor(db, { ...registration, nomination }),
      );
      expect(recorded(db)).toEqual(receipt);
      expect(
        Option.isNone(
          Schema.decodeOption(EnrolmentReceipt)({
            ...receipt,
            nomination: { ...nomination, expires: expires - 1 },
          }),
        ),
      ).toBe(true);
      db.run("UPDATE installation SET greatest = ?", [now + 88]);
      expect(() => recorded(db)).toThrow();
      expect(db.query("SELECT id FROM quarantine").get()).toBeTruthy();
      db.run("UPDATE installation SET greatest = ?", [now + 90]);
      using restart = db.reopen();
      expect(() => recorded(restart)).toThrow();
      const resumed = yield* handoff(restart, original);
      const visitor = yield* Layer.build(resumed.visitor);
      const retried = enrolApprover(
        hostFor(restart, { ...registration, nomination }, resumed.receipts),
        confirm(yield* signIn({}, "check", nomination)),
      ).pipe(Effect.provideContext(visitor), at);
      expect((yield* Effect.flip(retried)).status).toBe(503);
    }).pipe(Effect.scoped),
  ));

test("a second matching journal cannot pair its insert with the original dispatch", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { hostFor, original, run, recorded, now, signIn, confirm } =
        yield* setup(db);
      using other = fresh();
      save(other, readReady(db));
      other.run("UPDATE dispatch_ready SET seeded=1");
      other.run(
        "CREATE TABLE enrolment (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)",
      );
      const before = readReady(db);
      const foreign = yield* handoff(other, original);
      const { beginVerification } = hostFor(other, undefined, foreign.receipts);
      expect(
        (yield* Effect.flip(run(undefined, { beginVerification }))).status,
      ).toBe(503);
      for (const input of [
        confirm(),
        confirm(yield* signIn({ exp: now + 5 })),
      ]) {
        expect((yield* Effect.flip(run(input, hostFor(other)))).status).toBe(
          503,
        );
        expect(() => recorded(other)).toThrow();
        expect(readReady(other)).toEqual(before);
        expect(readReady(db)).toEqual(before);
      }
      expect(db.query("SELECT id FROM enrolment").get()).toBeNull();
    }).pipe(Effect.scoped),
  ));

test.each(["foreign connection", "foreign supervisor"])(
  "rejected preparation cannot replace a committed nomination after reply loss (%s)",
  (fault) =>
    Effect.runPromise(
      Effect.gen(function* () {
        using db = fresh();
        const { run, host, hostFor, registration, original, recorded } =
          yield* setup(db);
        expect(
          (yield* Effect.flip(run(undefined, { readback: () => null }))).status,
        ).toBe(503);
        const accepted = host.recorded();
        ok(accepted);
        using other = fresh();
        const before = readReady(db);
        save(other, before);
        other.run("UPDATE dispatch_ready SET seeded=1");
        other.run(
          "CREATE TABLE enrolment (id INTEGER PRIMARY KEY CHECK(id=1), data TEXT NOT NULL)",
        );
        const foreign = yield* handoff(other, original);
        const changed = ApproverNomination.make({
          ...accepted.nomination,
          id: ApproverNomination.fields.id.make("c".repeat(32)),
        });
        const adapter = hostFor(
          other,
          { ...registration, nomination: changed },
          fault === "foreign supervisor" ? foreign.receipts : undefined,
        );
        const prepare = Option.liftThrowable(() =>
          adapter.prepareReceipt(
            { ...accepted, nomination: changed },
            () => true,
            () => {},
          ),
        );
        const result = foreign.time.exclusive(() => prepare());
        expect(Option.isNone(result)).toBe(true);
        expect(readReady(other)).toEqual(before);
        expect(other.query("SELECT id FROM enrolment").get()).toBeNull();
        using restarted = db.reopen();
        expect(recorded(restarted)).toEqual(accepted);
        expect(readReady(restarted)).toEqual(before);
      }).pipe(Effect.scoped),
    ),
);

test("preparation retains the reviewed nominee even during a transient registration refresh", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = fresh();
      const { run, host, registration, recorded } = yield* setup(db);
      const { nomination } = registration;
      const { id } = nomination;
      const accepted = yield* run(undefined, {
        prepareReceipt(...args) {
          Object.assign(nomination, { id: "c".repeat(32) });
          try {
            host.prepareReceipt(...args);
          } finally {
            Object.assign(nomination, { id });
          }
        },
      });
      using restarted = db.reopen();
      expect(recorded(restarted)).toEqual(accepted);
    }).pipe(Effect.scoped),
  ));
