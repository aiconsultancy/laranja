import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import { Timestamp } from "../../src/hosts/diagnostic-contract.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { owner } from "./incident-fixture.ts";
import { setup } from "./incident-notice-fixture.ts";
import {
  DeliveryRequest,
  incidentReminder,
  NoticeDelivery,
} from "./incident-notice.ts";
import { agent, human } from "./signed-fixture.ts";

const encode = Schema.encodeEffect(Schema.fromJsonString(DeliveryRequest));
const decode = Schema.decodeEffect(Schema.fromJsonString(NoticeDelivery));
const poll = '{"action":"poll"}';
const endpoint = new URL("https://coordinator.example.org/reminder");

const browser = Effect.fnUntraced(function* (db: Database) {
  const { inbox, store, verify, recipientToken, clock, rules, now } =
    yield* setup(db);
  const signed = (principal: string) =>
    recipientToken(principal).pipe(Effect.provideService(Clock.Clock, clock));
  const token = yield* signed(human);
  const send = Effect.fnUntraced(function* (
    body: string,
    {
      url = endpoint.href,
      method = "POST",
      headers = {},
      current = () => inbox,
    }: {
      url?: string;
      method?: string;
      headers?: Record<string, string | null>;
      current?: () => unknown;
    } = {},
  ) {
    const fields = new Headers({
      "Cf-Access-Jwt-Assertion": token,
      Origin: endpoint.origin,
      "Sec-Fetch-Site": "same-origin",
      "X-Laranja-Command": "1",
      "Content-Type": "application/json",
      "Content-Length": String(new TextEncoder().encode(body).length),
    });
    for (const [name, value] of Object.entries(headers)) {
      if (value === null) fields.delete(name);
      else fields.set(name, value);
    }
    const request = new Request(url, { method, headers: fields, body });
    const response = yield* incidentReminder(
      endpoint,
      store,
      owner,
      current,
      verify,
      request,
    ).pipe(Effect.provideService(Clock.Clock, clock));
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return response;
  });
  const read = Effect.fnUntraced(function* (body: string) {
    const response = yield* send(body);
    expect(response.status).toBe(200);
    expect(response.headers.get("Content-Type")).toBe("application/json");
    const text = yield* Effect.promise(() => response.text());
    for (const value of [human, rules.observer, inbox.team, token])
      expect(text).not.toContain(value);
    return yield* decode(text, { onExcessProperty: "error" });
  });
  const before = store.writes();
  const pending = yield* read(poll);
  if (pending.state !== "pending")
    return yield* Effect.die("expected pending reminder");
  expect(pending.notice).toMatchObject({ id: inbox.id, count: 2 });
  expect(store.writes()).toBe(before);
  const ack = yield* encode({
    action: "acknowledge",
    delivery: pending.delivery,
  });
  return {
    send,
    read,
    store,
    before,
    ack,
    pending,
    rules,
    now,
    inbox,
    signed,
  };
});

function refused(response: Response) {
  expect(response.status).toBe(403);
  expect(response.body).toBeNull();
}

test("only the exact signed-in browser POST can acknowledge this private reminder", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { send, read, store, before, ack, pending, now, inbox } =
        yield* browser(db);
      const other = "https://other.example.org";
      let lookups = 0;
      const unexpected = () => {
        lookups++;
        return inbox;
      };
      for (const headers of [
        { "X-Laranja-Command": null },
        { "X-Laranja-Command": "0" },
        { Origin: null },
        { Origin: other },
        { "Sec-Fetch-Site": null },
        { "Sec-Fetch-Site": "same-site" },
        { "Content-Type": "text/plain" },
        { "Content-Encoding": "gzip" },
        { "Transfer-Encoding": "chunked" },
        { "Content-Length": null },
        { "Content-Length": String(ack.length - 1) },
        { "Content-Length": String(ack.length + 1) },
      ])
        refused(yield* send(ack, { headers, current: unexpected }));
      refused(yield* send(ack, { method: "PUT" }));
      refused(yield* send(ack, { url: endpoint.href + "?recipient=other" }));
      refused(
        yield* send(ack, {
          url: other + endpoint.pathname,
          headers: { Origin: other },
        }),
      );
      for (const altered of [
        "\ufeff" + ack,
        ack + " ",
        ack + " ".repeat(256),
        ack.replace("acknowledge", "acknowledg\\u0065"),
        ack.replace("{", '{"action":"poll",'),
        ack.replace("{", '{"delivery":"' + hash("other") + '",'),
        ack.replace("{", '{"recipient":"' + agent + '",'),
        '{"delivery":"' + pending.delivery + '","action":"acknowledge"}',
        '{"action":"acknowledge"}',
        '{"action":"attempt"}',
        '{"action":"poll","team":"support"}',
      ])
        refused(yield* send(altered, { current: unexpected }));
      expect(lookups).toBe(0);
      expect(store.writes()).toBe(before);
      expect(yield* read(poll)).toEqual(pending);
      const receipt = yield* read(ack);
      expect(receipt).toEqual({
        state: "acknowledged",
        delivery: pending.delivery,
        at: Timestamp.make(now),
      });
      expect(yield* read(ack)).toEqual(receipt);
      expect(yield* read(poll)).toEqual(receipt);
      expect(store.writes()).toBe(Number(before) + 1);
    }).pipe(Effect.scoped),
  ));

test("a current login and the same inbox grant are required even for a saved receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      using db = new Database();
      const { send, read, store, before, ack, pending, rules, inbox, signed } =
        yield* browser(db);
      const other = yield* signed(agent);
      const revoked = {
        ...inbox,
        registration: {
          ...inbox.registration,
          rules: { ...rules, revoked: [human] },
        },
      };
      const check = Effect.gen(function* () {
        for (const body of [poll, ack]) {
          for (const token of [null, other])
            refused(
              yield* send(body, {
                headers: { "Cf-Access-Jwt-Assertion": token },
              }),
            );
          refused(yield* send(body, { current: () => revoked }));
          refused(
            yield* send(body, {
              current: () => (db.inTransaction ? revoked : inbox),
            }),
          );
        }
        refused(yield* send(ack.replace(pending.delivery, hash("other"))));
      });
      yield* check;
      expect(store.writes()).toBe(before);
      expect(yield* read(poll)).toEqual(pending);
      const receipt = yield* read(ack);
      yield* check;
      expect(store.writes()).toBe(Number(before) + 1);
      expect(yield* read(poll)).toEqual(receipt);
    }).pipe(Effect.scoped),
  ));
