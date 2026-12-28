import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { owner, storage } from "./incident-fixture.ts";
import { type Storage } from "./incident-journal.ts";
import { setup } from "./incident-notice-fixture.ts";
import { deliverIncidentNotice, NoticeDelivery } from "./incident-notice.ts";
import { agent, human } from "./signed-fixture.ts";

export type DeliveryContract<
  T extends Brand.Brand<"IncidentDeliveryId"> =
    typeof NoticeDelivery.Type.delivery,
> = T;

const poll = { action: "poll" };
const delivery = Effect.fnUntraced(function* (db: Database) {
  const fixture = yield* setup(db);
  const { inbox, store, verify, recipientToken, clock } = fixture;
  const run = (
    input: unknown,
    source: Storage = store,
    principal: string = human,
    current: () => unknown = () => ({ ...inbox, recipient: principal }),
    time: Clock.Clock = clock,
  ) =>
    recipientToken(principal).pipe(
      Effect.orDie,
      Effect.flatMap((token) =>
        deliverIncidentNotice(
          input,
          source,
          owner,
          current,
          verify,
          new Request("https://coordinator.example.org", {
            headers: { "Cf-Access-Jwt-Assertion": token },
          }),
        ),
      ),
      Effect.provideService(Clock.Clock, time),
    );
  const pending = yield* run(poll);
  if (pending.state !== "pending")
    return yield* Effect.die("expected a pending notice");
  const ack = { action: "acknowledge", delivery: pending.delivery };
  return { ...fixture, run, pending, ack };
});

test("one receipt survives a lost response, restart, duplicate acknowledgement and further evidence", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        store,
        run,
        ack,
        pending,
        submit,
        report,
        now,
        read,
        inbox,
        clock,
      } = yield* delivery(db);
      const before = store.writes();
      expect(yield* run(poll)).toEqual(pending);
      expect(store.writes()).toBe(before);
      const codec = Schema.fromJsonString(NoticeDelivery);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(pending),
        ),
      ).toEqual(pending);
      const lost = {
        ...store,
        transactionSync: <A>(f: () => A): A => {
          store.transactionSync(f);
          throw new Error("reply lost");
        },
      };
      expect((yield* Effect.flip(run(ack, lost))).status).toBe(403);
      expect(store.writes()).toBe(Number(before) + 1);
      using reboot = Database.deserialize(db.serialize());
      const reopened = storage(reboot);
      yield* clock.setTime(now + 1000);
      const receipt = yield* run(poll, reopened);
      expect(receipt).toMatchObject({
        state: "acknowledged",
        at: now,
        delivery: ack.delivery,
      });
      expect(yield* run(ack, reopened)).toEqual(receipt);
      expect(reopened.writes()).toBe(0);
      const extra = {
        ...report,
        sample: { ...report.sample, id: hash("third"), at: now + 1000 },
      };
      expect(yield* submit(reopened, undefined, extra)).toBe("recorded");
      reopened.transactionSync(() => {
        reopened.kv.put("applied", {
          ...inbox.registration.target,
          operation: "deploy-r43",
          generation: 43,
        });
        reopened.kv.put("appliedAt", now + 1000);
      });
      const recorded = reopened.writes();
      expect(yield* run(poll, reopened)).toEqual(receipt);
      expect(yield* run(ack, reopened)).toEqual(receipt);
      expect((yield* read(human, () => inbox, reopened)).count).toBe(3);
      const other = yield* run(poll, reopened, agent);
      expect(other.state).toBe("pending");
      expect(other.delivery).not.toBe(ack.delivery);
      expect((yield* Effect.flip(run(ack, reopened, agent))).status).toBe(403);
      const { rules } = inbox.registration;
      const { policy } = rules;
      const team = "another";
      const otherTeam = {
        ...policy,
        members: [...policy.members, { team, principal: human }],
        grants: [
          ...policy.grants,
          { team, production: "Viewer", preview: null },
        ],
      };
      const next = yield* run(poll, reopened, human, () => ({
        ...inbox,
        team,
        registration: {
          ...inbox.registration,
          rules: { ...rules, policy: otherTeam },
        },
      }));
      expect(next.state).toBe("pending");
      expect(next.delivery).not.toBe(ack.delivery);
      expect(reopened.writes()).toBe(recorded);
    }).pipe(Effect.scoped),
  ));

test("recheck the assignment, recipient and observer on every read and acknowledgement", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, run, ack, inbox, rules, clock, now } = yield* delivery(db);
      const before = store.writes();
      const current = () => inbox;
      const delayed = {
        ...clock,
        currentTimeMillisUnsafe: () =>
          db.inTransaction ? now + 3_600_000 : now,
      };
      for (const input of [ack, poll]) {
        for (const revoked of [human, rules.observer]) {
          const moved = () =>
            db.inTransaction
              ? {
                  ...inbox,
                  registration: {
                    ...inbox.registration,
                    rules: { ...rules, revoked: [revoked] },
                  },
                }
              : inbox;
          const denied = yield* Effect.flip(run(input, store, human, moved));
          expect(denied.status).toBe(403);
          expect(denied.body).toBeNull();
        }
        expect(
          (yield* Effect.flip(run(input, store, human, current, delayed)))
            .status,
        ).toBe(403);
      }
      for (const input of [
        { ...ack, delivery: hash("other") },
        { ...ack, recipient: agent },
        { action: "acknowledge" },
        { ...poll, address: "other" },
      ]) {
        expect((yield* Effect.flip(run(input))).status).toBe(403);
      }
      expect(store.writes()).toBe(before);
      yield* run(ack);
      for (const input of [ack, poll]) {
        const denied = yield* Effect.flip(
          run(input, store, human, () => ({
            ...inbox,
            registration: {
              ...inbox.registration,
              rules: { ...rules, revoked: [human] },
            },
          })),
        );
        expect(denied.status).toBe(403);
        expect(denied.headers.get("Cache-Control")).toBe("no-store");
      }
      expect(store.writes()).toBe(Number(before) + 1);
    }).pipe(Effect.scoped),
  ));

test("do not confirm a discarded write or replace a contradictory receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, run, ack, now, pending } = yield* delivery(db);
      const discarded = { ...store, kv: { ...store.kv, put: () => undefined } };
      const before = store.writes();
      expect((yield* Effect.flip(run(ack, discarded))).status).toBe(403);
      expect(yield* run(poll)).toEqual(pending);
      expect(store.writes()).toBe(before);
      const receipt = {
        state: "acknowledged",
        delivery: ack.delivery,
        at: now,
      };
      for (const patch of [
        { at: now + 1 },
        { at: now - 30001 },
        { delivery: hash("foreign") },
        { state: "bad" },
        { unknown: 1 },
      ]) {
        store.transactionSync(() =>
          store.kv.put("incident-ack:" + ack.delivery, {
            ...receipt,
            ...patch,
          }),
        );
        const writes = store.writes();
        for (const input of [poll, ack]) {
          expect((yield* Effect.flip(run(input))).status).toBe(403);
        }
        expect(store.writes()).toBe(writes);
      }
    }).pipe(Effect.scoped),
  ));

test("roll back an acknowledgement when its readback identifies a different reminder", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, run, ack, now, pending } = yield* delivery(db);
      const foreign = {
        ...store,
        kv: {
          ...store.kv,
          put: (key: string) =>
            store.kv.put(key, {
              state: "acknowledged",
              delivery: hash("foreign"),
              at: now,
            }),
        },
      };
      expect((yield* Effect.flip(run(ack, foreign))).status).toBe(403);
      expect(yield* run(poll)).toEqual(pending);
      expect(yield* run(ack)).toMatchObject({
        state: "acknowledged",
        delivery: ack.delivery,
      });
    }).pipe(Effect.scoped),
  ));
