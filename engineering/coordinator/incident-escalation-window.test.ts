import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";

import { Effect } from "effect";

import { backup, primary, trial } from "./incident-escalation-fixture.ts";
import { human } from "./signed-fixture.ts";

test("only an authenticated poll replays the journal, once in the delivery transaction", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, clock, store } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const scans: boolean[] = [];
    const source = {
      ...store,
      kv: {
        ...store.kv,
        list: (options: Parameters<typeof store.kv.list>[0]) => {
          if (options.prefix === "order:") scans.push(db.inTransaction);
          return store.kv.list(options);
        },
      },
    };
    const unsigned = new Request("https://coordinator.example.org");
    expect((yield* Effect.flip(poll(undefined, source, unsigned))).status).toBe(
      403,
    );
    for (const at of [staged.stagedAt - 1, staged.nomination.until]) {
      yield* clock.setTime(at);
      expect((yield* Effect.flip(poll(undefined, source))).status).toBe(403);
    }
    yield* clock.setTime(staged.stagedAt);
    const { inbox } = staged;
    const { registration } = inbox;
    for (const actor of [human, primary, backup]) {
      const rules = { ...registration.rules, revoked: [actor] };
      const current = () => ({
        ...staged,
        inbox: { ...inbox, registration: { ...registration, rules } },
      });
      expect((yield* Effect.flip(poll(current, source))).status).toBe(403);
    }
    // Both JOSE validation and the subsequent Access identity check
    // must precede the summary, even across a signing key lookup.
    const { stagedAt, nomination } = staged;
    for (const [first, second] of [
      [nomination.until, stagedAt],
      [stagedAt, nomination.until],
      [
        nomination.primary.hold.order.expires,
        nomination.primary.hold.order.expires,
      ],
    ] as const) {
      const access: number[] = [];
      const time = {
        ...clock,
        currentTimeMillis: Effect.sync(() => {
          const value = access.length ? second : first;
          access.push(value);
          return value;
        }),
        currentTimeMillisUnsafe: () => stagedAt,
      };
      expect(
        (yield* Effect.flip(
          poll(undefined, source, undefined, undefined, time),
        )).status,
      ).toBe(403);
      expect(access).toEqual([first, second]);
    }
    // The summary already observed expiry. A rewind before preparation
    // must not reopen the window, even if every later sample is in time.
    const expiry = staged.nomination.primary.hold.order.expires;
    const samples: number[] = [];
    const rewind = {
      ...clock,
      currentTimeMillisUnsafe: () => {
        if (!db.inTransaction) return staged.stagedAt;
        const now = samples.length ? staged.stagedAt : expiry;
        samples.push(now);
        return now;
      },
    };
    expect(
      (yield* Effect.flip(
        poll(undefined, source, undefined, undefined, rewind),
      )).status,
    ).toBe(403);
    expect(samples).toEqual([expiry, staged.stagedAt]);
    expect(scans).toEqual([]);
    yield* poll(undefined, source);
    expect(scans).toEqual([true]);
    // The final sample still decides delivery if replay crosses the
    // backup deadline or the clock regresses within the active window.
    for (const end of [staged.nomination.until, staged.stagedAt]) {
      const before = scans.length;
      const time = {
        ...clock,
        currentTimeMillisUnsafe: () =>
          scans.length === before ? staged.stagedAt + 1 : end,
      };
      expect(
        (yield* Effect.flip(
          poll(undefined, source, undefined, undefined, time),
        )).status,
      ).toBe(403);
      expect(scans.length).toBe(before + 1);
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("oversized operator history is refused before decoding its entries", () =>
  Effect.gen(function* () {
    using db = new Database();
    const { staged, poll, store, clock } = yield* trial(db);
    yield* clock.setTime(staged.stagedAt);
    const accesses: number[] = [];
    const excess = Array.from({ length: 257 }, () => ({}));
    Object.defineProperty(excess, 0, {
      get() {
        accesses.push(0);
        return {};
      },
    });
    for (const key of ["history", "candidates"]) {
      expect(
        (yield* Effect.flip(poll(() => ({ ...staged, [key]: excess }), store)))
          .status,
      ).toBe(403);
    }
    expect(accesses).toEqual([]);
    expect((yield* poll()).incident).toBe(staged.inbox.id);
  }).pipe(Effect.scoped, Effect.runPromise));
