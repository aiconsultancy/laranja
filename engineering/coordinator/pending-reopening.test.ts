import { expect, test } from "bun:test";

import { Effect } from "effect";

import {
  readPilotRelease,
  servingState,
} from "../../src/hosts/production-release.ts";
import { encodeFence } from "../../src/release/index.ts";
import {
  attempts,
  backup,
  covered,
  decodeRecord,
  drill,
  parties,
  pause,
  publish,
  reopening,
  restorePaused,
  type Site,
} from "./approval-site-fixture.ts";
import { approvalKey } from "./handover-approval.ts";
import { OrderDigest } from "./handover-order.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import {
  human as operator,
  reviewer as approver,
  scope,
} from "./signed-fixture.ts";

const interruptReopening = Effect.fnUntraced(function* (
  site: Site,
  host: CoordinatorRuntime,
  fault: `${"fail" | "lose" | "beat" | "fence"}-reopening`,
) {
  yield* site.importPilot;
  yield* site.run(pause, site.paused);
  const fence = yield* site.readRelease;
  const pin = yield* site.stage(restorePaused);
  expect((yield* site.approve(pin)).status).toBe(200);
  yield* site.put(scope + "/approval-fault", fault);
  const admitted = (yield* site.snapshot).storage[
    approvalKey(OrderDigest.make(pin))
  ];
  expect((yield* site.submit(operator, pin)).status).not.toBe(200);
  const control = yield* host.control;
  yield* Effect.promise(() => control.delete(scope + "/approval-fault"));
  const after = yield* site.snapshot;
  expect(attempts(after)).toEqual({
    fence: fence.version,
    approvals: [admitted],
  });
  expect(reopening(after)).toBeUndefined();
  return { pin, admitted, fence, after };
});
test.each(["same order", "backup order"])(
  "a lost R2 confirmation keeps its original approval: %s",
  (next) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { pin, admitted } = yield* interruptReopening(
          site,
          host,
          "lose-reopening",
        );
        const reopened = { epoch: 3, writer: "pilot", pointer: site.first };
        const written = yield* site.readRelease;
        expect(written.text).toBe(site.bytes + "\n");
        // A visible stamp proves the switch, but cannot authorise the caller.
        yield* site.pinReceipt(restorePaused);
        const before = yield* site.snapshot;
        yield* site.loadSnapshot({
          ...before.storage,
          ["handover:reopening-attempts"]: {
            fence: written.version,
            approvals: [admitted],
          },
        });
        yield* host.restart;
        const damaged = yield* site.snapshot;
        expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        expect(yield* site.snapshot).toEqual(damaged);
        yield* site.loadSnapshot(before.storage);
        yield* site.put(scope + "/fixture-time", {
          phase: "commit",
          at: site.candidate.active.receipt.expires,
        });
        expect((yield* site.submit(operator, pin)).status).toBe(403);
        yield* host.restart;
        expect(yield* site.snapshot).toEqual(before);
        // Each repeat has a newer approval than the write that landed.
        if (next === "backup order") {
          yield* site.run(restorePaused, reopened, covered);
          expect(reopening(yield* site.snapshot)).toEqual(admitted);
        }
        expect(yield* site.run(restorePaused, reopened)).toBe(pin);
        const settled = yield* site.snapshot;
        expect(settled.storage[approvalKey(OrderDigest.make(pin))]).not.toEqual(
          admitted,
        );
        expect(reopening(settled)).toEqual(admitted);
        expect(attempts(settled)).toBeUndefined();
        expect(yield* site.readRelease).toEqual(written);
      }),
    ),
  30_000,
);

test.each(["same approval", "backup order"])(
  "a Restore write that never reached R2 can be repeated: %s",
  (next) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, first, readRelease, snapshot, stage, submit } = site;
        const { pin, admitted, fence } = yield* interruptReopening(
          site,
          host,
          "fail-reopening",
        );
        expect(yield* readRelease).toEqual(fence);
        const backedUp = next === "backup order";
        const order = backedUp ? yield* stage(restorePaused, covered) : pin;
        if (backedUp) expect((yield* approve(order, backup)).status).toBe(200);
        const response = yield* submit(operator, order);
        expect(response.status).toBe(200);
        expect(yield* Effect.promise<unknown>(() => response.json())).toEqual({
          epoch: 3,
          writer: "pilot",
          pointer: first,
        });
        expect((yield* readRelease).text).toBe(site.bytes + "\n");
        const settled = yield* snapshot;
        expect(reopening(settled)).toEqual(
          backedUp
            ? settled.storage[approvalKey(OrderDigest.make(order))]
            : admitted,
        );
        expect(attempts(settled)).toBeUndefined();
        // Inspect through the original order even if the backup reopened R2.
        yield* site.pinReceipt(restorePaused);
        const beforeRead = yield* snapshot;
        const read = yield* site.readReceipt(operator, pin);
        expect(read.status).toBe(200);
        const winner = yield* decodeRecord(reopening(settled));
        expect(yield* Effect.promise<unknown>(() => read.json())).toEqual({
          order: pin,
          approvedAt: (yield* decodeRecord(admitted)).approvedAt,
          receipt: settled.storage["handover:receipt:" + restorePaused.epoch],
          reopening: {
            _tag: "Confirmed",
            stamp: order + ":" + winner.approvedAt,
          },
        });
        expect(yield* snapshot).toEqual(beforeRead);
        // Renewing the winning order replaces its approval. Only the exact
        // SQLite execution can still corroborate the old decision.
        expect(
          (yield* approve(order, backedUp ? backup : approver)).status,
        ).toBe(200);
        const renewed = yield* snapshot;
        const latest = yield* decodeRecord(
          renewed.storage[approvalKey(OrderDigest.make(order))],
        );
        expect(latest.approvedAt).toBeGreaterThan(winner.approvedAt);
        const checked = yield* site.readReceipt(operator, pin);
        expect(checked.status).toBe(backedUp ? 409 : 200);
        expect(yield* Effect.promise<unknown>(() => checked.json())).toEqual({
          order: pin,
          approvedAt: (yield* decodeRecord(admitted)).approvedAt,
          receipt: settled.storage["handover:receipt:" + restorePaused.epoch],
          ...(backedUp
            ? { reopeningEvidence: "unverified" }
            : {
                reopening: {
                  _tag: "Confirmed",
                  stamp: order + ":" + winner.approvedAt,
                },
              }),
        });
        expect(yield* snapshot).toEqual(renewed);
      }),
    ),
  30_000,
);

test.each(["fail-reopening", "lose-reopening", "beat-reopening"] as const)(
  "without R2's stamp an unconfirmed Restore stays unresolved: %s",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, readRelease, snapshot, stage, submit } = site;
        const { pin, fence, after } = yield* interruptReopening(
          site,
          host,
          fault,
        );
        const other = yield* stage(restorePaused, covered);
        expect((yield* approve(other, backup)).status).toBe(200);
        const store = yield* host.bucket;
        const refuseBoth = Effect.gen(function* () {
          const before = yield* readRelease;
          for (const named of [covered, parties]) {
            const order = yield* stage(restorePaused, named);
            expect([pin, other]).toContain(order);
            expect((yield* submit(operator, order)).status).toBe(409);
          }
          const { storage } = yield* snapshot;
          expect(yield* readRelease).toEqual(before);
          expect(attempts({ ...after, storage })).toEqual(attempts(after));
          expect(reopening({ ...after, storage })).toBeUndefined();
        });
        // Somebody writes the same bytes by hand, closes the pilot again or
        // publishes a later release. None of these shows which write landed.
        if (fault !== "beat-reopening")
          yield* Effect.promise(() => store.put("release", site.bytes + "\n"));
        expect((yield* readRelease).text).toBe(site.bytes + "\n");
        yield* site.pinReceipt(restorePaused);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(200);
        yield* refuseBoth;
        yield* Effect.promise(() => store.put("release", fence.text));
        yield* refuseBoth;
        yield* publish(site, host);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(200);
        yield* refuseBoth;
      }),
    ),
  30_000,
);

test(
  "a pending Restore cannot overwrite a fence rewritten during retry proof",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { pin, fence, after } = yield* interruptReopening(
          site,
          host,
          "fail-reopening",
        );
        yield* site.put(scope + "/approval-fault", "rewrite-pilot");
        expect((yield* site.submit(operator, pin)).status).toBe(409);
        const closed = yield* site.readRelease;
        expect(closed.text).toBe(fence.text);
        expect(closed.version).not.toBe(fence.version);
        expect((yield* site.snapshot).storage).toEqual(after.storage);
      }),
    ),
  30_000,
);

test(
  "R2 refuses a Restore that a new recovery fence overtakes",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, first, readRelease, snapshot, stage, submit } = site;
        const other = yield* stage(restorePaused, covered);
        expect((yield* approve(other, backup)).status).toBe(200);
        const { pin } = yield* interruptReopening(
          site,
          host,
          "fence-reopening",
        );
        // A new fence version changes the ETag, and the pilot still serves the
        // same files without accepting a release.
        const closed = yield* readRelease;
        expect(closed.text).toBe(yield* encodeFence("recovery-1", first));
        const store = yield* host.bucket;
        expect(yield* servingState(store)).toEqual(first);
        const refused = yield* Effect.flip(readPilotRelease(store));
        expect(refused).toMatchObject({ status: 409 });
        expect(yield* stage(restorePaused, covered)).toBe(other);
        const before = yield* snapshot;
        expect((yield* approve(other, backup)).status).toBe(409);
        expect((yield* submit(operator, other)).status).toBe(409);
        expect(yield* stage(restorePaused)).toBe(pin);
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* snapshot).storage).toEqual(before.storage);
        expect(yield* readRelease).toEqual(closed);
      }),
    ),
  30_000,
);

test.each(["lose-reopening", "late-reopening"])(
  "R2's stamp picks the approval that landed from several attempts: %s",
  (outcome) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, first, put, readRelease, snapshot, stage, submit } =
          site;
        const { pin, admitted, fence } = yield* interruptReopening(
          site,
          host,
          "fail-reopening",
        );
        const other = yield* stage(restorePaused, covered);
        expect((yield* approve(other, backup)).status).toBe(200);
        const fault = scope + "/approval-fault";
        yield* put(fault, outcome);
        expect((yield* submit(operator, other)).status).not.toBe(200);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(fault));
        const uncertain = yield* snapshot;
        const newest = uncertain.storage[approvalKey(OrderDigest.make(other))];
        expect(attempts(uncertain)).toEqual({
          fence: fence.version,
          approvals: [admitted, newest],
        });
        const reopened = { epoch: 3, writer: "pilot", pointer: first };
        const written = yield* readRelease;
        // The second order tried the write too. Reading through the first
        // order must not confirm either one, even with a stamp visible in R2.
        yield* site.pinReceipt(restorePaused);
        yield* host.restart;
        const beforeRead = yield* snapshot;
        const read = yield* site.readReceipt(operator, pin);
        expect(read.status).toBe(200);
        const firstAttempt = yield* decodeRecord(admitted);
        const secondAttempt = yield* decodeRecord(newest);
        expect(yield* Effect.promise<unknown>(() => read.json())).toEqual({
          order: pin,
          approvedAt: firstAttempt.approvedAt,
          receipt: uncertain.storage["handover:receipt:" + restorePaused.epoch],
          reopening: {
            _tag: "Unconfirmed",
            fence: fence.version,
            stamps: [
              pin + ":" + firstAttempt.approvedAt,
              other + ":" + secondAttempt.approvedAt,
            ],
          },
        });
        expect(yield* snapshot).toEqual(beforeRead);
        expect(yield* site.run(restorePaused, reopened)).toBe(pin);
        expect(reopening(yield* snapshot)).toEqual(
          outcome === "late-reopening" ? admitted : newest,
        );
        const settled = yield* snapshot;
        const winner = reopening(settled);
        expect(settled.storage["handover:reopening"]).toEqual({
          winner,
          history: attempts(uncertain),
        });
        yield* site.loadSnapshot({
          ...settled.storage,
          ["handover:reopening"]: {
            winner,
            history: { fence: written.version, approvals: [admitted, newest] },
          },
        });
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* approve(pin)).status).toBe(409);
        const truncated = {
          ...settled.storage,
          ["handover:reopening"]: {
            winner,
            history: { fence: fence.version, approvals: [winner] },
          },
        };
        const wrongWinner = {
          ...settled.storage,
          ["handover:reopening"]: {
            winner: outcome === "late-reopening" ? newest : admitted,
            history: attempts(uncertain),
          },
        };
        yield* site.loadSnapshot(wrongWinner);
        yield* host.restart;
        const denied = yield* site.readReceipt(operator, pin);
        expect(denied.status).toBe(409);
        expect(yield* Effect.promise(() => denied.text())).toBe("");
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* approve(pin)).status).toBe(409);
        expect(yield* stage(restorePaused, covered)).toBe(other);
        expect((yield* approve(other, backup)).status).toBe(409);
        expect(yield* stage(restorePaused)).toBe(pin);
        expect((yield* snapshot).storage).toEqual(wrongWinner);
        expect(yield* readRelease).toEqual(written);
        yield* site.loadSnapshot(settled.storage);
        expect((yield* approve(pin)).status).toBe(200);
        expect(reopening(yield* snapshot)).toEqual(winner);
        yield* site.loadSnapshot(truncated);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        yield* site.loadSnapshot({
          ...settled.storage,
          ["handover:reopening"]: { winner },
        });
        expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        if (outcome === "late-reopening") {
          expect(yield* stage(restorePaused, covered)).toBe(other);
          // The backup lost the race. Its attempt still constrains renewal.
          yield* site.loadSnapshot({
            ...settled.storage,
            [approvalKey(OrderDigest.make(other))]: admitted,
          });
          yield* host.restart;
          expect((yield* approve(other, backup)).status).toBe(409);
          expect((yield* site.readReceipt(operator, pin)).status).toBe(409);
        }
        expect(yield* readRelease).toEqual(written);
      }),
    ),
  30_000,
);
