import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Clock, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import {
  owner,
  r42,
  restart,
  route,
  signed,
  storage,
} from "./incident-fixture.ts";
import {
  rebuildIncident,
  rebuildSignedIncident,
  recordFailure,
  Subject,
} from "./incident-journal.ts";
import { observer } from "./signed-fixture.ts";

const decode = Schema.decodeEffect(Subject);

test("signed observer evidence retains attribution through restart and rechecks every retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        store,
        submit,
        report,
        registration,
        replacement,
        successor,
        reporter,
        transfers,
      } = yield* signed(db);
      const writes = store.writes();
      expect(yield* submit(store)).toBe("recorded");
      expect(store.writes()).toBe((writes ?? 0) + 1);
      const snapshot = rebuildSignedIncident(store, owner, registration);
      expect(snapshot).toMatchObject({
        first: { ...report.sample, reporter },
        count: 1,
      });
      using restarted = Database.deserialize(db.serialize());
      const reopened = storage(restarted);
      expect(rebuildSignedIncident(reopened, owner, registration)).toEqual(
        snapshot,
      );
      expect(yield* submit(reopened)).toBe("replay");
      const changed = {
        ...report,
        sample: { ...report.sample, at: report.sample.at + 1 },
      };
      expect(yield* submit(reopened, undefined, changed)).toBe("conflict");
      const { rules } = registration;
      const revoked = {
        ...registration,
        rules: { ...rules, revoked: [observer] },
      };
      expect(yield* submit(reopened, () => revoked)).toBe("denied");
      const rotated = {
        ...registration,
        rules: {
          ...rules,
          observer: replacement,
          expiries: rules.expiries.map((row) => ({
            ...row,
            principal: row.principal === observer ? replacement : row.principal,
          })),
        },
      };
      expect(yield* submit(reopened, () => rotated, report, successor)).toBe(
        "conflict",
      );
      for (const { policy, token } of transfers) {
        const updated = {
          ...registration,
          rules: { ...rules, policy: { ...rules.policy, ...policy } },
        };
        expect(yield* submit(reopened, () => updated, report, token)).toBe(
          "conflict",
        );
      }
      expect(reopened.writes()).toBe(0);
      expect(rebuildSignedIncident(reopened, owner, registration)).toEqual(
        snapshot,
      );
      const next = { ...restart(4, report.sample.at + 1), role: "serving" };
      expect(yield* submit(reopened, undefined, { ...r42, sample: next })).toBe(
        "recorded",
      );
      expect(
        rebuildSignedIncident(reopened, owner, registration),
      ).toMatchObject({
        first: { ...report.sample, reporter },
        latest: { ...next, reporter },
        count: 2,
        peakRestarts: 4,
      });
      expect(reopened.writes()).toBe(1);
      expect(reopened.kv.get("applied")).toEqual(registration.target);
    }).pipe(Effect.scoped),
  ));

test("deny unverified identities, revoked or changing grants, stale measurements and foreign pins before persistence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        store,
        submit,
        report,
        registration,
        refused,
        now,
        clock,
        reporter,
      } = yield* signed(db);
      const { rules, target } = registration;
      const before = store.writes();
      for (const token of refused) {
        expect(yield* submit(store, undefined, report, token)).toBe("denied");
      }
      const { sample, scope, release } = report;
      for (const input of [
        { ...report, reporter },
        { ...report, sample: { ...sample, reporter } },
        { ...report, sample: { ...sample, at: now + 1 } },
        { ...report, sample: { ...sample, at: now - 30_001 } },
        { ...report, sample: { ...route, at: now } },
        { ...report, scope: { ...scope, operation: "other" } },
        { ...report, scope: { ...scope, serviceId: "other" } },
        { ...report, scope: { ...scope, projectId: "other" } },
        { ...report, release: { ...release, generation: 41 } },
        { ...report, release: { ...release, artifactDigest: hash("other") } },
      ])
        expect(yield* submit(store, undefined, input)).toBe("denied");
      for (const changed of [
        { ...rules, scope: "studio/other/production" },
        {
          ...rules,
          policy: {
            ...rules.policy,
            changeScope: { organizationId: "other", projectId: "shop" },
          },
        },
        { ...rules, revoked: [observer] },
        {
          ...rules,
          delegations: [
            {
              id: "nominated",
              agent: observer,
              delegator: "user:owner",
              team: "ops",
              operation: target.operation,
              plan: target.plan,
              generation: target.generation - 1,
              expires: now + 60_000,
            },
          ],
        },
        { ...rules, expiries: [{ principal: observer, expires: now }] },
        { ...rules, policy: { ...rules.policy, runner: observer } },
        { ...rules, policy: { ...rules.policy, verifiers: [observer] } },
      ])
        expect(
          yield* submit(store, () => ({ ...registration, rules: changed })),
        ).toBe("denied");
      for (const latest of [
        undefined,
        { ...registration, serviceId: "other" },
        { ...registration, rules: { ...rules, revoked: [observer] } },
        {
          ...registration,
          rules: {
            ...rules,
            policy: { ...rules.policy, audience: "b".repeat(64) },
          },
        },
      ])
        expect(
          yield* submit(store, () =>
            db.inTransaction ? latest : registration,
          ),
        ).toBe("denied");
      expect(store.writes()).toBe(before);
      yield* clock.setTime(now + 1);
      expect(yield* submit(store)).toBe("denied");
      yield* clock.setTime(now + 3_600_000);
      expect(
        yield* submit(store, undefined, {
          ...report,
          sample: { ...sample, at: now + 3_600_000 },
        }),
      ).toBe("denied");
      yield* clock.setTime(now);
      const plans = [
        { release: hash("other") },
        { id: hash("other") },
        { evidence: hash("other") },
        { evidence: undefined },
        { kind: undefined },
      ].map((change) => ({ ...target, plan: { ...target.plan, ...change } }));
      for (const [key, value, since] of [
        ["applied", { ...target, operation: "other" }, sample.at],
        ["applied", { ...target, generation: 41 }, sample.at],
        ...plans.map((applied) => ["applied", applied, sample.at] as const),
        ["applied", target, sample.at + 1],
        ["pending", target, sample.at],
      ] as const) {
        store.transactionSync(() => {
          store.kv.put(key, value);
          store.kv.put("appliedAt", since);
        });
        const writes = store.writes();
        expect(yield* submit(store)).toBe("denied");
        expect(store.writes()).toBe(writes);
      }
      expect(rebuildSignedIncident(store, owner, registration)).toBe("missing");
      db.run("DELETE FROM kv WHERE key='pending'");
      expect(yield* submit(store)).toBe("recorded");
    }).pipe(Effect.scoped),
  ));

test("expiry after verification but before commit refuses a still-fresh report", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, submit, report, clock, expires } = yield* signed(db);
      yield* clock.setTime(expires - 1);
      const input = {
        ...report,
        sample: { ...report.sample, at: expires - 1 },
      };
      const delayed: Clock.Clock = {
        ...clock,
        currentTimeMillisUnsafe: () =>
          db.inTransaction ? expires : expires - 1,
      };
      const writes = store.writes();
      expect(yield* submit(store, undefined, input, undefined, delayed)).toBe(
        "denied",
      );
      expect(store.writes()).toBe(writes);
      expect(yield* submit(store, undefined, input)).toBe("recorded");
    }).pipe(Effect.scoped),
  ));

test("signed evidence has independent identity, capacity and strict attribution", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, submit, report, reporter, registration } =
        yield* signed(db);
      const subject = yield* decode(r42);
      // Seed a pre-intake journal with its original key and wire shape.
      const legacyId = hash(
        [
          owner,
          r42.scope.serviceId,
          r42.scope.operation,
          r42.release.generation,
          r42.release.artifactDigest,
        ].join("/"),
      );
      store.transactionSync(() =>
        store.kv.put("incident:" + legacyId, {
          subject,
          samples: [report.sample],
        }),
      );
      expect(recordFailure(store, owner, subject, "serving", report)).toBe(
        "replay",
      );
      expect(
        recordFailure(store, owner, subject, "serving", {
          ...report,
          sample: { ...report.sample, reporter },
        }),
      ).toBe("invalid");
      for (let i = 1; i < 64; i++)
        recordFailure(store, owner, subject, "candidate", {
          ...r42,
          sample: restart(i, i),
        });
      expect(rebuildIncident(store, owner, subject)).toMatchObject({
        count: 64,
      });
      expect(rebuildSignedIncident(store, owner, registration)).toBe("missing");
      expect(yield* submit(store)).toBe("recorded");
      const result = rebuildSignedIncident(store, owner, registration);
      if (typeof result === "string") return yield* Effect.fail(result);
      expect(result.id).not.toBe(legacyId);
      expect(result).toMatchObject({
        count: 1,
        first: { ...report.sample, reporter },
      });
      expect(rebuildIncident(store, owner, subject)).toMatchObject({
        count: 64,
      });
      const another = (i: number) => ({
        ...report,
        sample: { ...report.sample, id: hash("signed-" + i) },
      });
      for (let i = 1; i < 64; i++)
        expect(yield* submit(store, undefined, another(i))).toBe("recorded");
      const writes = store.writes();
      expect(yield* submit(store, undefined, another(64))).toBe("full");
      expect(yield* submit(store)).toBe("replay");
      expect(
        yield* submit(store, undefined, {
          ...report,
          sample: { ...report.sample, at: report.sample.at + 1 },
        }),
      ).toBe("conflict");
      expect(store.writes()).toBe(writes);
      const key = "signed-incident:" + result.id;
      for (const sample of [
        report.sample,
        { ...report.sample, reporter: observer },
        { ...report.sample, reporter: { ...reporter, issuer: undefined } },
        { ...report.sample, reporter: { ...reporter, audience: undefined } },
      ]) {
        store.transactionSync(() =>
          store.kv.put(key, {
            receipt: {
              target: store.kv.get("applied"),
              appliedAt: store.kv.get("appliedAt"),
            },
            subject,
            samples: [sample],
          }),
        );
        expect(rebuildSignedIncident(store, owner, registration)).toBe(
          "corrupt",
        );
        expect(yield* submit(store)).toBe("corrupt");
      }
    }).pipe(Effect.scoped),
  ));

test("a switch starting between authentication and commit prevents recording", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, submit, registration } = yield* signed(db);
      const racing = {
        ...store,
        transactionSync: <T>(run: () => T) =>
          store.transactionSync(() => {
            store.kv.put("pending", registration.target);
            return run();
          }),
      };
      expect(yield* submit(racing)).toBe("denied");
      expect(rebuildSignedIncident(store, owner, registration)).toBe("missing");
      db.run("DELETE FROM kv WHERE key='pending'");
      expect(yield* submit(store)).toBe("recorded");
    }).pipe(Effect.scoped),
  ));
