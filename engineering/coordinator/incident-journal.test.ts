import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import type { DurableObjectStorage } from "@cloudflare/workers-types";
import { type Brand, Effect, Option, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { Scope } from "./environment.ts";
import {
  rebuildIncident,
  recordFailure,
  Sample,
  Subject,
} from "./incident-journal.ts";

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

const owner = Scope.make("studio/shop/production");
const r42 = {
  scope: {
    organizationId: "studio",
    projectId: "shop",
    environment: "production",
    serviceId: "storefront",
    operation: "deploy-r42",
  },
  release: { generation: 42, artifactDigest: hash("R42") },
} satisfies typeof Subject.Encoded;
const route = {
  id: hash("probe-1"),
  role: "candidate",
  at: 100,
  signal: {
    kind: "route",
    route: "candidate",
    status: 503,
    outcome: "unknown",
  },
} satisfies typeof Sample.Encoded;
const restart = (restarts: number, at: number) =>
  ({
    id: hash("restart-" + restarts),
    role: "candidate",
    at,
    signal: { kind: "termination", reason: "Error", exitCode: 1, restarts },
  }) satisfies typeof Sample.Encoded;
const decode = Schema.decodeEffect(Subject);
const json = Schema.fromJsonString(Schema.Unknown);
const parse = Schema.decodeOption(json);
const encode = Schema.encodeOption(json);

// Match the coordinator's synchronous SQLite KV boundary, with a second
// database instance for restart and a write counter to detect replay writes.
function storage(db: Database) {
  db.run(
    "CREATE TABLE IF NOT EXISTS kv (key TEXT PRIMARY KEY, value TEXT NOT NULL)",
  );
  const read = db.query<{ value: string }, [string]>(
    "SELECT value FROM kv WHERE key=?",
  );
  return {
    kv: {
      get(key: string) {
        const row = read.get(key);
        return row ? Option.getOrNull(parse(row.value)) : undefined;
      },
      put(key: string, value: unknown) {
        expect(db.inTransaction).toBe(true);
        db.run("INSERT OR REPLACE INTO kv VALUES (?, ?)", [
          key,
          Option.getOrNull(encode(value)),
        ]);
      },
    },
    transactionSync: <T>(run: () => T) => db.transaction(run)(),
    writes: () =>
      db.query<{ count: number }, []>("SELECT total_changes() AS count").get()
        ?.count,
  };
}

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
