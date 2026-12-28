import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { type Brand, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { Scope } from "./environment.ts";
import { owner, r42, route, signed, storage } from "./incident-fixture.ts";
import {
  rebuildIncident,
  recordFailure,
  Sample,
  Subject,
} from "./incident-journal.ts";
import { observer } from "./signed-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
type Compatible<T extends Parameters<typeof recordFailure>[0]> = T;
export type Contract = [
  Compatible<DurableObjectStorage>,
  Has<"IncidentSampleId", typeof Sample.Type.id>,
  Has<
    "CoordinatorIncidentId",
    Exclude<ReturnType<typeof rebuildIncident>, string>["id"]
  >,
];

const restart = (restarts: number, at: number) =>
  ({
    id: hash("restart-" + restarts),
    role: "candidate",
    at,
    signal: { kind: "termination", reason: "Error", exitCode: 1, restarts },
  }) satisfies typeof Sample.Encoded;
const decode = Schema.decodeEffect(Subject);
test("R42 groups one 503 and four restarts through out-of-order delivery, replay and restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const store = storage(db);
      const target = yield* decode(r42);
      const send = (sample: unknown) =>
        recordFailure(store, owner, target, "candidate", { ...r42, sample });
      expect(rebuildIncident(store, owner, target)).toBe("missing");
      const initial = send(route);
      expect(initial).toMatchObject({
        first: route,
        latest: route,
        count: 1,
        peakRestarts: null,
      });
      const worker = storage(db);
      const reportRestart = (restarts: number, at: number) =>
        recordFailure(worker, owner, target, "candidate", {
          ...r42,
          sample: restart(restarts, at),
        });
      expect(reportRestart(2, 102)).toMatchObject({ count: 2 });
      expect(reportRestart(1, 90)).toMatchObject({ first: route, count: 3 });
      expect(send(route)).toBe("replay");
      expect(reportRestart(4, 104)).toMatchObject({ count: 4 });
      const final = reportRestart(3, 105);
      expect(final).toMatchObject({
        ...r42,
        first: route,
        latest: restart(3, 105),
        count: 5,
        peakRestarts: 4,
      });
      expect(store.writes()).toBe(5);

      using restored = Database.deserialize(db.serialize());
      const reopened = storage(restored);
      expect(rebuildIncident(reopened, owner, target)).toEqual(final);
      const repeat = (sample: unknown) =>
        recordFailure(reopened, owner, target, "candidate", { ...r42, sample });
      expect(repeat(route)).toBe("replay");
      expect(repeat(restart(1, 90))).toBe("replay");
      expect(repeat({ ...route, at: 105 })).toBe("conflict");
      expect(
        repeat({ ...route, signal: { ...route.signal, status: 502 } }),
      ).toBe("conflict");
      expect(reopened.writes()).toBe(0);
      expect(rebuildIncident(reopened, owner, target)).toEqual(final);
    }),
  ));

test("pins each report to one environment, operation, service and immutable release", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const store = storage(db);
      const target = yield* decode(r42);
      const payload = { ...r42, sample: route };
      const first = recordFailure(store, owner, target, "candidate", payload);
      expect(recordFailure(store, owner, target, "serving", payload)).toBe(
        "mismatch",
      );
      for (const change of [
        { organizationId: "other" },
        { projectId: "other" },
        { environment: "staging" as const },
        { serviceId: "backend" },
        { operation: "other" },
      ]) {
        const scope = { ...r42.scope, ...change };
        const sibling = yield* decode({ ...r42, scope });
        const siblingOwner = Scope.make(
          [scope.organizationId, scope.projectId, scope.environment].join("/"),
        );
        const other = { ...sibling, sample: restart(1, 105) };
        expect(recordFailure(store, owner, target, "candidate", other)).toBe(
          "mismatch",
        );
        if (siblingOwner !== owner) {
          expect(recordFailure(store, owner, sibling, "candidate", other)).toBe(
            "wrong-environment",
          );
          expect(rebuildIncident(store, owner, sibling)).toBe(
            "wrong-environment",
          );
        }
        expect(
          recordFailure(store, siblingOwner, sibling, "candidate", other),
        ).toMatchObject({ count: 1, scope });
        expect(rebuildIncident(store, owner, target)).toEqual(first);
      }
      for (const change of [
        { generation: 41 },
        { artifactDigest: hash("R41") },
      ]) {
        const release = { ...r42.release, ...change };
        expect(
          recordFailure(store, owner, target, "candidate", {
            ...payload,
            release,
          }),
        ).toBe("mismatch");
        const sibling = yield* decode({ ...r42, release });
        expect(rebuildIncident(store, owner, sibling)).toBe("missing");
      }
      const serving = { ...restart(1, 200), role: "serving" };
      expect(
        recordFailure(store, owner, target, "serving", {
          ...r42,
          sample: serving,
        }),
      ).toMatchObject({ first: route, latest: serving, count: 2 });
      expect(recordFailure(store, owner, target, "candidate", payload)).toBe(
        "replay",
      );
    }),
  ));

test("rejects non-failures, malformed IDs and unredacted input before storage", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const store = storage(db);
      const target = yield* decode(r42);
      for (const sample of [
        { ...route, id: "arbitrary-label" },
        { ...route, message: "CANARY" },
        { ...route, at: 0 },
        { ...route, role: "serving" },
        ...[
          { status: 200 },
          { status: 200, outcome: "success" },
          { status: 302, outcome: "failure" },
          { status: null, outcome: "unreachable" },
          { response: "CANARY" },
        ].map((change) => ({
          ...route,
          signal: { ...route.signal, ...change },
        })),
        restart(-1, 101),
        {
          ...route,
          signal: {
            ...restart(1, 101).signal,
            exitCode: 0,
            reason: "Completed",
          },
        },
      ]) {
        expect(
          recordFailure(store, owner, target, "candidate", { ...r42, sample }),
        ).toBe("invalid");
      }
      expect(store.writes()).toBe(0);
      // A route status of 4xx or 5xx overrides a contradictory outcome.
      for (const change of [
        { status: 200, outcome: "failure" },
        { status: 400, outcome: "success" },
        { status: 503, outcome: "success" },
      ]) {
        const sample = {
          ...route,
          id: hash("probe-" + change.status),
          signal: { ...route.signal, ...change },
        };
        expect(
          recordFailure(store, owner, target, "candidate", { ...r42, sample }),
        ).toMatchObject({ latest: sample });
      }
    }),
  ));

test("bounded history refuses overflow without evicting IDs and fails closed on corruption", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const store = storage(db);
      const target = yield* decode(r42);
      const send = (sample: unknown) =>
        recordFailure(store, owner, target, "candidate", { ...r42, sample });
      const initial = send(route);
      if (typeof initial === "string") return yield* Effect.fail(initial);
      for (let i = 1; i < 64; i++)
        expect(send(restart(i, i))).toMatchObject({ count: i + 1 });
      expect(send(restart(64, 64))).toBe("full");
      expect(send(route)).toBe("replay");
      expect(send({ ...route, at: 1 })).toBe("conflict");
      expect(rebuildIncident(store, owner, target)).toMatchObject({
        first: route,
        count: 64,
      });
      expect(store.writes()).toBe(64);
      for (const bad of [
        { subject: target, samples: [] },
        { subject: target, samples: [route, route] },
        { subject: target, samples: [route], secret: "CANARY" },
        {
          subject: { ...target, release: { ...r42.release, generation: 41 } },
          samples: [route],
        },
      ]) {
        const key = "incident:" + initial.id;
        store.transactionSync(() => store.kv.put(key, bad));
        expect(send(route)).toBe("corrupt");
        expect(rebuildIncident(store, owner, target)).toBe("corrupt");
        expect(store.kv.get(key)).toEqual(bad);
      }
    }),
  ));

test("signed observer evidence retains attribution through restart and rechecks every retry", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, submit, report, registration, replacement, successor } =
        yield* signed(db);
      const target = yield* decode(r42);
      const writes = store.writes();
      expect(yield* submit(store)).toBe("recorded");
      expect(store.writes()).toBe((writes ?? 0) + 1);
      const snapshot = rebuildIncident(store, owner, target);
      expect(snapshot).toMatchObject({
        first: { ...report.sample, reporter: observer },
        count: 1,
      });
      using restarted = Database.deserialize(db.serialize());
      const reopened = storage(restarted);
      expect(rebuildIncident(reopened, owner, target)).toEqual(snapshot);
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
      expect(reopened.writes()).toBe(0);
      expect(rebuildIncident(reopened, owner, target)).toEqual(snapshot);
      const next = { ...restart(4, report.sample.at + 1), role: "serving" };
      expect(yield* submit(reopened, undefined, { ...r42, sample: next })).toBe(
        "recorded",
      );
      expect(rebuildIncident(reopened, owner, target)).toMatchObject({
        first: { ...report.sample, reporter: observer },
        latest: { ...next, reporter: observer },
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
      const { store, submit, report, registration, refused, now, clock } =
        yield* signed(db);
      const { rules, target } = registration;
      const before = store.writes();
      for (const token of refused) {
        expect(yield* submit(store, undefined, report, token)).toBe("denied");
      }
      const { sample, scope, release } = report;
      for (const input of [
        { ...report, reporter: observer },
        { ...report, sample: { ...sample, reporter: observer } },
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
      for (const [key, value, since] of [
        ["applied", { ...target, operation: "other" }, sample.at],
        [
          "applied",
          { ...target, plan: { ...target.plan, id: hash("other") } },
          sample.at,
        ],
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
      expect(rebuildIncident(store, owner, yield* decode(r42))).toBe("missing");
    }).pipe(Effect.scoped),
  ));
