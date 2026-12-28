import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { signed, storage, owner, r42 } from "./incident-fixture.ts";
import {
  IncidentRecovery,
  Subject,
  rebuildSignedIncident,
  reconcileIncident,
  type Storage,
} from "./incident-journal.ts";
import { deliverIncidentNotice } from "./incident-notice.ts";
import { human, observer } from "./signed-fixture.ts";

const operator = Effect.fnUntraced(function* (
  external: Database,
  db: Database,
) {
  const {
    store,
    submit,
    now,
    report,
    recipientToken,
    registration,
    clock,
    verify,
  } = yield* signed(external);
  const local = storage(db);
  const subject = yield* Schema.decodeEffect(Subject)(r42);
  const rules = {
    ...registration.rules,
    policy: {
      ...registration.rules.policy,
      members: [{ team: "operators", principal: human }],
      grants: [
        { team: "operators", production: "Admin" as const, preview: null },
      ],
    },
  };
  const recovery = {
    operator: human,
    appliedAt: report.sample.at,
    replacedAt: now + 5_000,
    registration: { ...registration, rules },
  } satisfies typeof IncidentRecovery.Encoded;
  const auth = (token: string) =>
    new Request("https://coordinator.example.org", {
      method: "POST",
      headers: { "Cf-Access-Jwt-Assertion": token },
    });
  const login = auth(
    yield* recipientToken(human).pipe(
      Effect.provideService(Clock.Clock, clock),
    ),
  );
  const resolve = () => recovery;
  const run = (
    current: () => unknown = resolve,
    destination: Storage = local,
    source: Storage = store,
    request = login,
  ) =>
    reconcileIncident(
      destination,
      source,
      owner,
      current,
      verify,
      request,
    ).pipe(Effect.provideService(Clock.Clock, clock));
  const inbox = (id: string, input: unknown, source: Storage = local) =>
    deliverIncidentNotice(
      input,
      source,
      owner,
      () => ({
        id,
        registration: recovery.registration,
        team: "operators",
        recipient: human,
      }),
      verify,
      login,
    ).pipe(Effect.provideService(Clock.Clock, clock));
  const sample = (id: string) => ({
    ...report,
    sample: { ...report.sample, id: hash(id), at: now },
  });
  return {
    run,
    local,
    store,
    now,
    clock,
    submit,
    subject,
    rules,
    recovery,
    auth,
    recipientToken,
    inbox,
    sample,
  };
});

test("reconcile a signed outage journal after replacement without reopening an acknowledged reminder", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const { submit, store, local, run, sample, recovery, now, clock, inbox } =
        yield* operator(external, db);
      expect(yield* submit(store, undefined, sample("offline"))).toBe(
        "recorded",
      );
      local.transactionSync(() => {
        local.kv.put("applied", store.kv.get("applied"));
        local.kv.put("appliedAt", store.kv.get("appliedAt"));
      });
      expect(yield* submit(local, undefined, sample("online"))).toBe(
        "recorded",
      );
      const initial = rebuildSignedIncident(
        local,
        owner,
        recovery.registration,
      );
      if (typeof initial === "string")
        return yield* Effect.die("expected incident");
      const pending = yield* inbox(initial.id, { action: "poll" });
      const ack = yield* inbox(initial.id, {
        action: "acknowledge",
        delivery: pending.delivery,
      });
      const replacement = { generation: 43 };
      local.transactionSync(() => local.kv.put("applied", replacement));
      yield* clock.setTime(now + 90_000);
      expect(yield* submit(store, undefined, sample("late"))).toBe("denied");
      const prior = store.writes();
      const interrupted = {
        ...local,
        transactionSync: <A>(run: () => A): A => {
          local.transactionSync(run);
          throw new Error("response lost");
        },
      };
      expect(yield* run(undefined, interrupted)).toBe("unavailable");
      expect(yield* run()).toBe("replay");
      expect(yield* inbox(initial.id, { action: "poll" })).toEqual(ack);
      expect(store.writes()).toBe(prior);
      expect(local.kv.get("applied")).toEqual(replacement);
      const final = rebuildSignedIncident(local, owner, recovery.registration);
      expect(final).toMatchObject({
        id: initial.id,
        first: initial.first,
        count: 2,
      });
      using reboot = Database.deserialize(db.serialize());
      using archived = Database.deserialize(external.serialize());
      const reopened = storage(reboot);
      expect(yield* run(undefined, reopened, storage(archived))).toBe("replay");
      expect(yield* inbox(initial.id, { action: "poll" }, reopened)).toEqual(
        ack,
      );
      expect(reopened.writes()).toBe(0);
      expect(
        rebuildSignedIncident(reopened, owner, recovery.registration),
      ).toEqual(final);
    }).pipe(Effect.scoped),
  ));

test("recheck current grants and refuse wrong deployment, window, observer or actor", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const {
        submit,
        store,
        local,
        run,
        sample,
        rules,
        recovery,
        now,
        clock,
        auth,
        recipientToken,
      } = yield* operator(external, db);
      expect(yield* submit(store, undefined, sample("offline"))).toBe(
        "recorded",
      );
      yield* clock.setTime(now + 90_000);
      for (const patch of [
        { appliedAt: now - 1 },
        { replacedAt: now },
        { replacedAt: now + 91000 },
        { operator: "user:other" },
        { registration: { ...recovery.registration, serviceId: "other" } },
        {
          registration: {
            ...recovery.registration,
            target: { ...recovery.registration.target, generation: 41 },
          },
        },
        ...[human, observer].map((id) => ({
          registration: {
            ...recovery.registration,
            rules: { ...rules, revoked: [id] },
          },
        })),
        {
          registration: {
            ...recovery.registration,
            rules: { ...rules, policy: { ...rules.policy, members: [] } },
          },
        },
      ]) {
        const bad = { ...recovery, ...patch };
        for (const resolve of [
          () => bad,
          () => (db.inTransaction ? bad : recovery),
        ])
          expect(yield* run(resolve)).toBe("denied");
      }
      expect(
        yield* run(
          undefined,
          local,
          store,
          auth(yield* recipientToken(observer)),
        ),
      ).toBe("denied");
      expect(local.writes()).toBe(0);
      expect(
        (yield* Effect.all([run(), run()], { concurrency: 2 })).sort(),
      ).toEqual(["recorded", "replay"]);
      expect(local.writes()).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("conflicting IDs cannot partially import a journal and a failed readback rolls back", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      using scratch = new Database();
      const { submit, store, local, run, sample, recovery, now, clock } =
        yield* operator(external, db);
      local.transactionSync(() => {
        local.kv.put("applied", store.kv.get("applied"));
        local.kv.put("appliedAt", store.kv.get("appliedAt"));
      });
      expect(yield* submit(store, undefined, sample("first"))).toBe("recorded");
      const shared = sample("shared");
      expect(yield* submit(store, undefined, shared)).toBe("recorded");
      expect(
        yield* submit(local, undefined, {
          ...shared,
          sample: { ...shared.sample, at: now - 1 },
        }),
      ).toBe("recorded");
      const original = rebuildSignedIncident(
        local,
        owner,
        recovery.registration,
      );
      yield* clock.setTime(now + 60_000);
      expect(yield* run()).toBe("conflict");
      expect(
        rebuildSignedIncident(local, owner, recovery.registration),
      ).toEqual(original);
      const empty = storage(scratch);
      const corrupt = {
        ...empty,
        kv: { ...empty.kv, put: (key: string) => empty.kv.put(key, {}) },
      };
      expect(yield* run(undefined, corrupt)).toBe("unavailable");
      expect(rebuildSignedIncident(empty, owner, recovery.registration)).toBe(
        "missing",
      );
      store.transactionSync(() => store.kv.put("pending", true));
      expect(yield* run(undefined, empty)).toBe("denied");
      expect(rebuildSignedIncident(empty, owner, recovery.registration)).toBe(
        "missing",
      );
    }).pipe(Effect.scoped),
  ));

test("restored targets cannot reuse a signed incident across different applied receipts", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const { submit, store, local, run, sample, recovery, subject, inbox } =
        yield* operator(external, db);
      const { registration, appliedAt } = recovery;
      const { target } = registration;
      const current = () => ({ ...recovery, replacedAt: null });
      expect(yield* submit(store, undefined, sample("offline"))).toBe(
        "recorded",
      );
      for (const patch of [
        { id: hash("other-plan") },
        { evidence: hash("other-proof") },
        {},
      ]) {
        using restored = new Database();
        const into = storage(restored);
        const other = { ...target, plan: { ...target.plan, ...patch } };
        into.transactionSync(() => {
          into.kv.put("applied", other);
          into.kv.put(
            "appliedAt",
            Object.keys(patch).length ? appliedAt : appliedAt - 1,
          );
        });
        expect(
          yield* submit(
            into,
            () => ({
              ...registration,
              target: other,
              appliedAt: Object.keys(patch).length ? appliedAt : appliedAt - 1,
            }),
            sample("other"),
          ),
        ).toBe("recorded");
        into.transactionSync(() => {
          into.kv.put("applied", target);
          into.kv.put("appliedAt", appliedAt);
        });
        const otherHistory = rebuildSignedIncident(into, owner, {
          ...registration,
          target: other,
          appliedAt: Object.keys(patch).length ? appliedAt : appliedAt - 1,
        });
        if (typeof otherHistory === "string")
          return yield* Effect.die("expected original incident");
        expect(rebuildSignedIncident(into, owner, registration)).toBe(
          "missing",
        );
        expect(
          (yield* Effect.flip(inbox(otherHistory.id, { action: "poll" }, into)))
            .status,
        ).toBe(403);
        expect(yield* run(current, local, into)).toBe("denied");
        expect(local.writes()).toBe(0);
        expect(yield* run(current, into)).toBe("recorded");
        expect(yield* submit(into, undefined, sample("another"))).toBe(
          "recorded",
        );
        expect(rebuildSignedIncident(into, owner, registration)).toMatchObject({
          count: 2,
        });
        expect(
          rebuildSignedIncident(into, owner, {
            ...registration,
            target: other,
            appliedAt: Object.keys(patch).length ? appliedAt : appliedAt - 1,
          }),
        ).toEqual(otherHistory);
        using empty = new Database();
        const restoredFirst = storage(empty);
        const previousAt = appliedAt - 1;
        restoredFirst.transactionSync(() => {
          restoredFirst.kv.put("applied", other);
          restoredFirst.kv.put("appliedAt", previousAt);
        });
        expect(yield* run(current, restoredFirst)).toBe("recorded");
        const earlier = {
          ...registration,
          target: other,
          appliedAt: previousAt,
        };
        expect(
          yield* submit(restoredFirst, () => earlier, sample("offline")),
        ).toBe("recorded");
        const left = rebuildSignedIncident(restoredFirst, owner, registration);
        const right = rebuildSignedIncident(restoredFirst, owner, earlier);
        if (typeof left === "string" || typeof right === "string")
          return yield* Effect.die("expected both receipts");
        expect(left.id).not.toBe(right.id);
        expect(left.count).toBe(1);
        expect(right.count).toBe(1);
      }
      expect(yield* run(current)).toBe("recorded");
      const imported = rebuildSignedIncident(
        local,
        owner,
        recovery.registration,
      );
      if (typeof imported === "string")
        return yield* Effect.die("expected incident");
      local.transactionSync(() =>
        local.kv.put("signed-incident:" + imported.id, {
          subject,
          samples: [imported.first],
        }),
      );
      expect(yield* run(current)).toBe("denied");
      expect(
        (yield* Effect.flip(inbox(imported.id, { action: "poll" }))).status,
      ).toBe(403);
    }).pipe(Effect.scoped),
  ));

test("capacity includes distinct samples only and readback cannot lose attribution", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const { submit, store, local, run, sample, recovery, subject } =
        yield* operator(external, db);
      const current = () => ({ ...recovery, replacedAt: null });
      const first = sample("0");
      expect(yield* submit(store, undefined, first)).toBe("recorded");
      const stripped = {
        ...local,
        kv: {
          ...local.kv,
          put: (key: string) =>
            local.kv.put(key, {
              receipt: {
                target: recovery.registration.target,
                appliedAt: recovery.appliedAt,
              },
              subject,
              samples: [first.sample],
            }),
        },
      };
      expect(yield* run(current, stripped)).toBe("unavailable");
      const loaded = rebuildSignedIncident(store, owner, recovery.registration);
      if (typeof loaded === "string" || !("reporter" in loaded.first))
        return yield* Effect.die("expected signed incident");
      const different = {
        ...loaded.first,
        reporter: {
          ...loaded.first.reporter,
          principal: "service:different.access",
        },
      };
      const revised = (samples: readonly unknown[]) => ({
        ...local,
        kv: {
          ...local.kv,
          put: (key: string) =>
            local.kv.put(key, {
              receipt: {
                target: recovery.registration.target,
                appliedAt: recovery.appliedAt,
              },
              subject,
              samples,
            }),
        },
      });
      expect(yield* run(current, revised([different]))).toBe("unavailable");
      expect(yield* submit(store, undefined, sample("1"))).toBe("recorded");
      expect(yield* run(current, revised([loaded.first]))).toBe("unavailable");
      expect(rebuildSignedIncident(local, owner, recovery.registration)).toBe(
        "missing",
      );
      local.transactionSync(() => {
        local.kv.put("applied", store.kv.get("applied"));
        local.kv.put("appliedAt", recovery.appliedAt);
      });
      for (let i = 0; i < 64; i++)
        expect(yield* submit(local, undefined, sample(String(i)))).toBe(
          "recorded",
        );
      const before = local.writes();
      expect(yield* run(current)).toBe("replay");
      expect(yield* submit(store, undefined, sample("65"))).toBe("recorded");
      expect(yield* run(current)).toBe("full");
      expect(local.writes()).toBe(before);
    }).pipe(Effect.scoped),
  ));

test("signed history rejects internally inconsistent targets and pre-application samples on every path", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const { submit, store, run, recovery, subject, sample } = yield* operator(
        external,
        db,
      );
      expect(yield* submit(store, undefined, sample("first"))).toBe("recorded");
      const result = rebuildSignedIncident(store, owner, recovery.registration);
      if (typeof result === "string")
        return yield* Effect.die("expected incident");
      const { target } = recovery.registration;
      const { appliedAt } = recovery;
      const current = () => ({ ...recovery, replacedAt: null });
      for (const patch of [
        { operation: "different" },
        { scope: "studio/other/production" },
        { generation: 43 },
        { plan: { ...target.plan, release: hash("different") } },
        {},
      ]) {
        const first = Object.keys(patch).length
          ? result.first
          : { ...result.first, at: appliedAt - 1 };
        store.transactionSync(() =>
          store.kv.put("signed-incident:" + result.id, {
            subject,
            samples: [first],
            receipt: { target: { ...target, ...patch }, appliedAt },
          }),
        );
        const before = store.writes();
        expect(rebuildSignedIncident(store, owner, recovery.registration)).toBe(
          "corrupt",
        );
        expect(yield* submit(store, undefined, sample("another"))).toBe(
          "corrupt",
        );
        expect(yield* run(current)).toBe("denied");
        expect(store.writes()).toBe(before);
      }
    }).pipe(Effect.scoped),
  ));

test("signed intake cannot confirm a discarded write", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using external = new Database();
      using db = new Database();
      const { submit, store, recovery } = yield* operator(external, db);
      const broken = { ...store, kv: { ...store.kv, put: () => undefined } };
      expect(yield* submit(broken)).toBe("unavailable");
      expect(rebuildSignedIncident(store, owner, recovery.registration)).toBe(
        "missing",
      );
      expect(yield* submit(store)).toBe("recorded");
    }).pipe(Effect.scoped),
  ));
