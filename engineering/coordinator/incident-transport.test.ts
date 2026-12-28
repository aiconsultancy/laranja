import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { hash } from "../../src/hosts/import-site.ts";
import { owner, storage } from "./incident-fixture.ts";
import type { Storage } from "./incident-journal.ts";
import { setup } from "./incident-notice-fixture.ts";
import {
  deliverIncidentNotice,
  transferIncidentNotice,
  TransportReply,
} from "./incident-notice.ts";
import { agent, human } from "./signed-fixture.ts";

const attempt = { action: "attempt" };
const fixture = Effect.fnUntraced(function* (db: Database) {
  const data = yield* setup(db);
  const { inbox, store, clock, verify } = data;
  const recipientToken: typeof data.recipientToken = (...args) =>
    data
      .recipientToken(...args)
      .pipe(Effect.provideService(Clock.Clock, clock));
  const target = { ...inbox, recipient: agent };
  const resolve = () => target;
  const token = yield* recipientToken(agent);
  const request = (assertion = token, method = "POST") =>
    new Request("https://coordinator.example.org", {
      method,
      headers: { "Cf-Access-Jwt-Assertion": assertion },
    });
  const transfer = (
    input: unknown = attempt,
    source: Storage = store,
    current: () => unknown = resolve,
    auth = request(),
  ) =>
    transferIncidentNotice(input, source, owner, current, verify, auth).pipe(
      Effect.provideService(Clock.Clock, clock),
    );
  const inboxCommand = (input: unknown) =>
    deliverIncidentNotice(input, store, owner, resolve, verify, request()).pipe(
      Effect.provideService(Clock.Clock, clock),
    );
  return { ...data, target, request, transfer, inboxCommand, recipientToken };
});
const lost = (store: Storage): Storage => ({
  ...store,
  transactionSync: <A>(run: () => A): A => {
    store.transactionSync(run);
    throw new Error("reply lost");
  },
});

test("a service destination groups repeats by stable ID across a lost offer, a lost receipt and restart", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, transfer, clock, now, report, submit, inboxCommand } =
        yield* fixture(db);
      const before = store.writes();
      expect((yield* Effect.flip(transfer(attempt, lost(store)))).status).toBe(
        403,
      );
      expect(yield* transfer()).toMatchObject({
        state: "waiting",
        retryAt: now + 5_000,
      });
      expect(store.writes()).toBe(Number(before) + 1);
      yield* clock.setTime(now + 5_000);
      const offer = yield* transfer();
      if (offer.state !== "offer") return yield* Effect.die("expected offer");
      const codec = Schema.fromJsonString(TransportReply);
      expect(
        yield* Schema.decodeEffect(codec)(
          yield* Schema.encodeEffect(codec)(offer),
        ),
      ).toEqual(offer);
      expect(Object.keys(offer).sort()).toEqual([
        "delivery",
        "id",
        "release",
        "scope",
        "state",
      ]);
      // The destination deduplicates before displaying. A dropped response
      // causes a retry even when the offer reached the destination.
      const displayed = new Set([offer.delivery]);
      expect(
        yield* submit(store, undefined, {
          ...report,
          sample: { ...report.sample, id: hash("another"), at: now + 5000 },
        }),
      ).toBe("recorded");
      yield* clock.setTime(now + 10_000);
      const repeated = yield* transfer();
      if (repeated.state !== "offer")
        return yield* Effect.die("expected retry");
      displayed.add(repeated.delivery);
      expect(displayed.size).toBe(1);
      expect(repeated).toEqual(offer);
      const received = { action: "received", delivery: offer.delivery };
      expect((yield* Effect.flip(transfer(received, lost(store)))).status).toBe(
        403,
      );
      using reboot = Database.deserialize(db.serialize());
      const reopened = storage(reboot);
      yield* clock.setTime(now + 15000);
      const receipt = yield* transfer(received, reopened);
      expect(receipt).toMatchObject({
        state: "received",
        at: now + 10000,
        delivery: offer.delivery,
      });
      expect(yield* transfer(attempt, reopened)).toEqual(receipt);
      expect(reopened.writes()).toBe(0);
      expect((yield* inboxCommand({ action: "poll" })).state).toBe("pending");
      const ack = yield* inboxCommand({
        action: "acknowledge",
        delivery: offer.delivery,
      });
      if (ack.state !== "acknowledged")
        return yield* Effect.die("expected acknowledgement");
      expect(yield* transfer()).toEqual(ack);
    }).pipe(Effect.scoped),
  ));

test("concurrent failures spend one attempt per interval and stop after the third", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, transfer, clock, now, inboxCommand } = yield* fixture(db);
      const start = store.writes();
      for (const wait of [0, 5000, 10000]) {
        yield* clock.setTime(now + wait);
        const responses = yield* Effect.all([transfer(), transfer()], {
          concurrency: 2,
        });
        expect(responses.map((r) => r.state).sort()).toEqual([
          "offer",
          "waiting",
        ]);
        yield* clock.setTime(now + wait + 4999);
        expect((yield* transfer()).state).toBe("waiting");
      }
      yield* clock.setTime(now + 15000);
      expect(yield* transfer()).toEqual({ state: "exhausted" });
      expect(store.writes()).toBe(Number(start) + 3);
      using reboot = Database.deserialize(db.serialize());
      const reopened = storage(reboot);
      expect(yield* transfer(attempt, reopened)).toEqual({
        state: "exhausted",
      });
      expect(reopened.writes()).toBe(0);
      const { delivery } = yield* inboxCommand({ action: "poll" });
      const late = yield* transfer({ action: "received", delivery }, reopened);
      expect(late).toMatchObject({
        state: "received",
        delivery,
        at: now + 15000,
      });
      expect(yield* transfer(attempt, reopened)).toEqual(late);
      expect(reopened.writes()).toBe(1);
    }).pipe(Effect.scoped),
  ));

test("never offer or confirm for a revoked, swapped or unassigned receiver", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const {
        transfer,
        store,
        clock,
        now,
        inboxCommand,
        request,
        inbox,
        target,
        recipientToken,
        rules,
      } = yield* fixture(db);
      const pending = yield* inboxCommand({ action: "poll" });
      const received = { action: "received", delivery: pending.delivery };
      expect((yield* Effect.flip(transfer(received))).status).toBe(403);
      expect((yield* transfer()).state).toBe("offer");
      const count = store.writes();
      yield* clock.setTime(now + 5000);
      const revoked = {
        ...target,
        registration: {
          ...target.registration,
          rules: { ...rules, revoked: [agent] },
        },
      };
      const humanRequest = request(yield* recipientToken(human));
      for (const command of [attempt, received]) {
        for (const refused of [
          transfer(command, store, () => revoked),
          transfer(command, store, () => (db.inTransaction ? revoked : target)),
          transfer(command, store, () => inbox, humanRequest),
          transfer(command, store, undefined, humanRequest),
          transfer(command, store, undefined, request(undefined, "GET")),
          transfer({ ...command, destination: "other" }),
        ])
          expect((yield* Effect.flip(refused)).status).toBe(403);
      }
      expect(
        (yield* Effect.flip(transfer({ ...received, delivery: hash("other") })))
          .status,
      ).toBe(403);
      expect(store.writes()).toBe(count);
      db.run("UPDATE kv SET value='{}' WHERE key LIKE 'incident-transport:%'");
      expect((yield* Effect.flip(transfer())).status).toBe(403);
      expect((yield* Effect.flip(transfer(received))).status).toBe(403);
      expect(store.writes()).toBe(Number(count) + 1);
    }).pipe(Effect.scoped),
  ));

test("an unconfirmed transport write rolls back and work acknowledgement suppresses further offers", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, transfer, clock, now, inboxCommand } = yield* fixture(db);
      const start = store.writes();
      const ignore = { ...store, kv: { ...store.kv, put: () => undefined } };
      expect((yield* Effect.flip(transfer(attempt, ignore))).status).toBe(403);
      expect(store.writes()).toBe(start);
      const offer = yield* transfer();
      if (offer.state !== "offer") return yield* Effect.die("expected offer");
      const received = { action: "received", delivery: offer.delivery };
      const corrupt = {
        ...store,
        kv: { ...store.kv, put: (key: string) => store.kv.put(key, {}) },
      };
      expect((yield* Effect.flip(transfer(received, corrupt))).status).toBe(
        403,
      );
      expect((yield* transfer()).state).toBe("waiting");
      const ack = yield* inboxCommand({
        action: "acknowledge",
        delivery: offer.delivery,
      });
      if (ack.state !== "acknowledged")
        return yield* Effect.die("expected acknowledgement");
      yield* clock.setTime(now + 5000);
      expect(yield* transfer()).toEqual(ack);
    }).pipe(Effect.scoped),
  ));

test("a second eligible service or another application cannot confirm the original offer", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { store, transfer, request, target, rules, recipientToken } =
        yield* fixture(db);
      const offer = yield* transfer();
      if (offer.state !== "offer") return yield* Effect.die("expected offer");
      const received = { action: "received", delivery: offer.delivery };
      const principal = "service:team.access";
      const policy = {
        ...rules.policy,
        members: [...rules.policy.members, { principal, team: target.team }],
      };
      const expiry = rules.expiries.find((e) => e.principal === agent);
      if (!expiry) return yield* Effect.die("missing grant");
      const next = {
        ...rules,
        policy,
        expiries: [...rules.expiries, { ...expiry, principal }],
      };
      const other = () => ({
        ...target,
        recipient: principal,
        registration: { ...target.registration, rules: next },
      });
      const signed = request(yield* recipientToken(principal));
      const second = yield* transfer(attempt, store, other, signed);
      if (second.state !== "offer")
        return yield* Effect.die("expected independent offer");
      expect(second.delivery).not.toBe(offer.delivery);
      expect(
        (yield* Effect.flip(transfer(received, store, other, signed))).status,
      ).toBe(403);
      const elsewhere = request(
        yield* recipientToken(agent, { aud: ["b".repeat(64)] }),
      );
      expect(
        (yield* Effect.flip(transfer(received, store, undefined, elsewhere)))
          .status,
      ).toBe(403);
      expect((yield* transfer(received)).state).toBe("received");
    }).pipe(Effect.scoped),
  ));

test("sign destination tokens on the transport clock when the caller crosses a second", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { now, clock, recipientToken, transfer, request, store } =
        yield* fixture(db);
      const token = yield* recipientToken(agent).pipe(
        Effect.provideService(Clock.Clock, {
          ...clock,
          currentTimeMillis: Effect.succeed(now + 1000),
        }),
      );
      expect(
        (yield* transfer(attempt, store, undefined, request(token))).state,
      ).toBe("offer");
      const future = yield* recipientToken(agent, {
        iat: Math.floor(now / 1000) + 1,
      });
      expect(
        (yield* Effect.flip(
          transfer(attempt, store, undefined, request(future)),
        )).status,
      ).toBe(403);
    }).pipe(Effect.scoped),
  ));
