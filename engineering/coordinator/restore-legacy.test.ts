import { expect, test } from "bun:test";

import { Effect, Option, Schema } from "effect";

import {
  activate,
  backup,
  covered,
  decodeRecord,
  drill,
  inspect,
  pause,
  restorePaused,
} from "./approval-site-fixture.ts";
import {
  ReopeningAttempts,
  reopeningAttemptsKey,
  reopeningKey,
} from "./handover-records.ts";
import { confirmReopening, reopenPilot } from "./reopening.ts";
import { restoreOrderKey } from "./restore-close.ts";
import { human as operator, scope } from "./signed-fixture.ts";

test.each(["no key", "digest"])(
  "a legacy close without attempts needs the unstamped marker (%s)",
  (format) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const pin = yield* site.stage(restorePaused);
        expect((yield* site.approve(pin)).status).toBe(200);
        yield* site.put(scope + "/fixture-time", {
          phase: "second",
          at: site.candidate.active.receipt.expires,
        });
        expect((yield* site.submit(operator, pin)).status).toBe(403);
        yield* site.pinReceipt(restorePaused);
        const storage = { ...(yield* site.snapshot).storage };
        expect(storage[reopeningAttemptsKey]).toBeUndefined();
        if (format === "digest") storage[restoreOrderKey] = pin;
        else delete storage[restoreOrderKey];
        yield* site.loadSnapshot(storage);
        yield* host.restart;
        const fence = yield* site.readRelease;
        const bucket = yield* host.bucket;
        const other = yield* site.stage(restorePaused, covered);
        for (const [body, approval] of [
          [site.bytes + "\n", "foreign"],
          [site.bytes + "\n", undefined],
          ["{}", undefined],
          [fence.text, "foreign"],
        ] as const) {
          yield* Effect.promise(() =>
            bucket.put(
              "release",
              body,
              approval ? { customMetadata: { approval } } : {},
            ),
          );
          yield* site.stage(restorePaused);
          const before = yield* site.snapshot;
          const read = yield* site.readReceipt(operator, pin);
          const renewal = yield* site.approve(pin);
          const retry = yield* site.submit(operator, pin);
          yield* site.stage(restorePaused, covered);
          const replacement = yield* site.approve(other, backup);
          expect([
            read.status,
            renewal.status,
            retry.status,
            replacement.status,
          ]).toEqual([409, 409, 409, 409]);
          expect(yield* Effect.promise(() => read.text())).toBe("");
          const after = yield* site.snapshot;
          expect(after.storage).toEqual(before.storage);
          expect(after.store).toEqual(before.store);
        }
        // A legacy close cannot distinguish an independently restored marker.
        yield* Effect.promise(() => bucket.put("release", fence.text));
        const read = yield* site.readReceipt(operator, pin);
        expect(read.status).toBe(200);
        expect(yield* Effect.promise<unknown>(() => read.json())).toMatchObject(
          { reopening: { _tag: "NoRecord" } },
        );
        expect((yield* site.approve(other, backup)).status).toBe(200);
        expect((yield* site.submit(operator, other)).status).toBe(200);
      }),
    ),
  30_000,
);

test.each(["lose-reopening", "late-reopening"])(
  "a legacy stamped winner fits the exact retained history budget (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const marker = yield* site.readRelease;
        const first = yield* site.stage(restorePaused);
        expect((yield* site.approve(first)).status).toBe(200);
        const key = scope + "/approval-fault";
        yield* site.put(key, "fail-reopening");
        expect((yield* site.submit(operator, first)).status).toBe(409);
        const second = yield* site.stage(restorePaused, covered);
        expect((yield* site.approve(second, backup)).status).toBe(200);
        yield* site.put(key, fault);
        expect((yield* site.submit(operator, second)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        const storage = { ...(yield* site.snapshot).storage };
        if (fault === "late-reopening") delete storage[restoreOrderKey];
        else storage[restoreOrderKey] = first;
        const winnerPin = fault === "late-reopening" ? first : second;
        const winner = yield* decodeRecord(
          storage["handover:approval:" + winnerPin],
        );
        const history = yield* Schema.decodeUnknownEffect(ReopeningAttempts)(
          storage[reopeningAttemptsKey],
        );
        const encode = Schema.encodeOption(
          Schema.fromJsonString(Schema.Unknown),
        );
        const size = (value: unknown) =>
          new TextEncoder().encode(Option.getOrThrow(encode(value))).byteLength;
        const limit = size(history);
        expect(size({ winner, history })).toBeGreaterThan(limit);
        const rows = new Map(Object.entries(storage));
        const model = {
          kv: {
            get: (key: string) => rows.get(key),
            put: (key: string, value: unknown) => {
              if (size(value) > limit) throw new RangeError("value too large");
              rows.set(key, value);
            },
            delete: (key: string) => rows.delete(key),
          },
          transactionSync: <T>(run: () => T) => run(),
        };
        expect(yield* confirmReopening(model, winner, () => false)).toBe(false);
        expect(rows.get(reopeningAttemptsKey)).toEqual(history);
        expect(yield* confirmReopening(model, winner, () => true)).toBe(true);
        expect(rows.has(reopeningAttemptsKey)).toBe(false);
        const saved = rows.get(reopeningKey);
        const index = winnerPin === first ? 0 : 1;
        const { fence, approvals } = history;
        expect(saved).toEqual([fence, index, approvals]);
        expect(size(saved)).toBeLessThanOrEqual(limit);
        // The same old attempt can also be retried while the marker is
        // still in place. Model the same exact SQLite value limit.
        rows.delete(reopeningKey);
        rows.set(reopeningAttemptsKey, history);
        const writes: string[] = [];
        const reopening = reopenPilot(
          {
            ...model,
            transactionSync: (run) => {
              if (fault === "late-reopening" && writes.length)
                throw new Error("SQLite unavailable after R2");
              return run();
            },
          },
          {
            put(_key, _text, options) {
              writes.push(options.customMetadata.approval);
              return Promise.resolve(true);
            },
          },
          { ...marker, etag: "unchanged", stamp: undefined },
          site.first,
          { approval: winner, validNow: () => true },
        );
        if (fault === "late-reopening") {
          const unavailable = yield* Effect.flip(reopening);
          expect(unavailable).toMatchObject({ status: 503 });
          expect(rows.has(reopeningKey)).toBe(false);
          expect(rows.get(reopeningAttemptsKey)).toEqual(history);
          // Retrying confirmation after the stamped R2 write never writes R2 twice.
          expect(yield* confirmReopening(model, winner, () => true)).toBe(true);
        } else yield* reopening;
        expect(writes).toEqual([winner.digest + ":" + winner.approvedAt]);
        expect(rows.get(reopeningKey)).toEqual(saved);
        yield* site.pinReceipt(restorePaused);
        yield* site.stage(restorePaused);
        yield* site.loadSnapshot(storage);
        yield* host.restart;
        const written = yield* site.readRelease;
        expect((yield* site.submit(operator, first)).status).toBe(200);
        const confirmed = (yield* site.snapshot).storage;
        expect(confirmed).toEqual(Object.fromEntries(rows));
        yield* host.restart;
        const reply = yield* site.readReceipt(operator, first);
        expect(reply.status).toBe(200);
        expect(
          yield* Effect.promise<unknown>(() => reply.json()),
        ).toMatchObject({
          reopening: {
            _tag: "Confirmed",
            stamp: winnerPin + ":" + winner.approvedAt,
          },
        });
        for (const damaged of [
          { [reopeningKey]: [fence, approvals.length, approvals] },
          { [reopeningKey]: [fence, 1 - index, approvals] },
          { [reopeningKey]: [fence, 0, [winner]] },
          { [restoreOrderKey]: { digest: first, fence } },
          { ["handover:approval:" + (index === 0 ? second : first)]: {} },
        ]) {
          yield* inspect(site, first, { ...confirmed, ...damaged }, 409);
          const frozen = yield* site.snapshot;
          expect((yield* site.approve(first)).status).toBe(409);
          const missing = "handover:approval:" + first in damaged;
          expect((yield* site.submit(operator, first)).status).toBe(
            missing ? 403 : 409,
          );
          expect(yield* site.snapshot).toEqual(frozen);
        }
        yield* site.loadSnapshot(confirmed);
        expect((yield* site.approve(first)).status).toBe(200);
        expect((yield* site.submit(operator, first)).status).toBe(200);
        expect(yield* site.readRelease).toEqual(written);
        if (index === 1) {
          // A proof read during an alternate order's retry can outlive
          // the reopened pointer and its stamp.
          yield* site.loadSnapshot(storage);
          yield* site.put(key, "publish-pilot");
          expect((yield* site.submit(operator, first)).status).toBe(409);
          expect((yield* site.snapshot).storage).toEqual(storage);
        }
      }),
    ),
  30_000,
);

test.each(["Import", "Pause", "Activate", "Restore", "Pause order"])(
  "handover checks serving evidence and source after proof (%s)",
  (step) =>
    drill((site) =>
      Effect.gen(function* () {
        const pausing = step.startsWith("Pause");
        if (step !== "Import") yield* site.importPilot;
        if (step === "Activate" || step === "Restore")
          yield* site.run(pause, site.paused);
        const instruction =
          step === "Import"
            ? site.importOrder
            : pausing
              ? pause
              : step === "Restore"
                ? restorePaused
                : activate;
        const pin = yield* site.stage(instruction);
        expect((yield* site.approve(pin)).status).toBe(200);
        const rewrite = step === "Pause order";
        yield* site.put(
          scope + "/approval-fault",
          rewrite ? "rewrite-on-order" : "switch-during-proof",
        );
        const before = yield* site.snapshot;
        const pilot = yield* site.readRelease;
        const result = yield* site.submit(operator, pin);
        const after = yield* site.snapshot;
        const current = yield* site.readRelease;
        if (rewrite) expect(current.version).not.toBe(pilot.version);
        else
          expect(after.provider).toMatchObject({
            target: { operation: "drift" },
          });
        expect(result.status).toBe(409);
        expect(current.text).toBe(pilot.text);
        expect(after.storage).toEqual(before.storage);
      }),
    ),
  30_000,
);

test(
  "a bare winner only proves a legacy reopening",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const { version: fence } = yield* site.readRelease;
        const first = yield* site.stage(restorePaused);
        expect((yield* site.approve(first)).status).toBe(200);
        const key = scope + "/approval-fault";
        yield* site.put(key, "fail-reopening");
        expect((yield* site.submit(operator, first)).status).toBe(409);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(key));
        const other = yield* site.run(
          restorePaused,
          { epoch: 3, writer: "pilot", pointer: site.first },
          covered,
        );
        const { storage } = yield* site.snapshot;
        const bare = {
          ...storage,
          [reopeningKey]: storage["handover:approval:" + other],
        };
        yield* site.pinReceipt(restorePaused);
        yield* site.loadSnapshot(bare);
        yield* host.restart;
        const before = yield* site.snapshot;
        expect((yield* site.readReceipt(operator, first)).status).toBe(409);
        expect((yield* site.approve(other, backup)).status).toBe(409);
        expect((yield* site.submit(operator, other)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        const older = { digest: first, fence };
        yield* inspect(site, first, { ...bare, [restoreOrderKey]: older }, 409);
        yield* inspect(
          site,
          first,
          { ...storage, [restoreOrderKey]: older },
          200,
        );
        yield* inspect(site, first, { ...bare, [restoreOrderKey]: first }, 200);
        expect((yield* site.submit(operator, other)).status).toBe(200);
      }),
    ),
  30_000,
);
