import { expect, test } from "bun:test";

import { Effect, Schema } from "effect";

import {
  readPilotRelease,
  servingState,
} from "../../src/hosts/production-release.ts";
import { encodeFence } from "../../src/release/index.ts";
import {
  activate,
  attempts,
  backup,
  covered,
  decodeRecord,
  drill,
  execution,
  parties,
  pause,
  reopening,
  restore,
  restorePaused,
  type Site,
} from "./approval-site-fixture.ts";
import { approvalKey } from "./handover-approval.ts";
import { OrderDigest } from "./handover-order.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import { human as operator, scope } from "./signed-fixture.ts";

test(
  "an interrupted Restore credits only the order that reopens the pilot",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const {
          approve,
          configure,
          first,
          put,
          readRelease,
          snapshot,
          stage,
          staffed,
          submit,
        } = site;
        const reopened = { epoch: 4, writer: "pilot", pointer: first };
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        // A second order for a completed step only reads its receipt.
        const idle = yield* site.run(pause, site.paused, covered);
        expect(execution(yield* snapshot, idle)).toBeUndefined();
        yield* site.run(activate, {
          epoch: 3,
          writer: "coordinator",
          pointer: first,
        });
        const fence = yield* readRelease;

        // Both approvals lapse after the SQLite gate and before the R2 write.
        const fault = scope + "/approval-fault";
        const interrupt = Effect.fnUntraced(function* (named: typeof parties) {
          const pin = yield* stage(restore, named);
          expect((yield* approve(pin, named.approver)).status).toBe(200);
          yield* put(fault, "expire-late");
          expect((yield* submit(operator, pin)).status).toBe(403);
          const control = yield* host.control;
          yield* Effect.promise(() => control.delete(fault));
          const after = yield* snapshot;
          expect(after.storage["handover:fence"]).toMatchObject({
            epoch: reopened.epoch,
          });
          expect(yield* readRelease).toEqual(fence);
          expect(reopening(after)).toBeUndefined();
          expect(attempts(after)).toBeUndefined();
          return { pin, after };
        });
        const closing = yield* interrupt(parties);
        const closed = yield* decodeRecord(
          execution(closing.after, closing.pin),
        );
        const failed = yield* interrupt(covered);
        expect(execution(failed.after, failed.pin)).toBeUndefined();

        // The first order finishes. Each write keeps the approval it used.
        expect(yield* site.run(restore, reopened)).toBe(closing.pin);
        expect((yield* readRelease).text).toBe(site.bytes + "\n");
        const done = yield* snapshot;
        expect(yield* decodeRecord(execution(done, closing.pin))).toEqual(
          closed,
        );
        const opened = yield* decodeRecord(reopening(done));
        expect(opened.digest).toBe(OrderDigest.make(closing.pin));
        expect(opened.approvedAt).toBeGreaterThan(closed.approvedAt);
        expect(yield* site.run(restore, reopened, covered)).toBe(failed.pin);
        const read = yield* snapshot;
        expect(execution(read, failed.pin)).toBeUndefined();
        expect(reopening(read)).toEqual(reopening(done));

        // Independent recovery fences the pilot again. No current approval of
        // a completed Restore can reopen it a second time.
        const store = yield* host.bucket;
        yield* Effect.promise(() => store.put("release", fence.text));
        const fencedAgain = yield* snapshot;
        const again = yield* readRelease;
        expect((yield* submit(operator, failed.pin)).status).toBe(409);
        yield* stage(restore);
        expect((yield* submit(operator, closing.pin)).status).toBe(409);
        expect(yield* readRelease).toEqual(again);
        expect((yield* snapshot).storage).toEqual(fencedAgain.storage);

        // The pilot moves on. Only the order that reopened it still answers.
        const encode = Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        );
        const next = yield* encode(site.state);
        yield* Effect.promise(() => store.put("release", next));
        yield* site.switchPilot(site.earlier, site.applied);
        yield* configure(staffed);
        const repeat = Effect.fnUntraced(function* (
          instruction: object,
          named: typeof parties = parties,
        ) {
          const pin = yield* stage(instruction, named);
          expect((yield* submit(operator, pin)).status).toBe(403);
          expect((yield* approve(pin, named.approver)).status).toBe(200);
          const before = yield* snapshot;
          const response = yield* submit(operator, pin);
          expect(yield* snapshot).toEqual(before);
          return response;
        });
        expect((yield* repeat(restore, covered)).status).toBe(409);
        expect((yield* repeat(activate)).status).toBe(409);
        const reply = yield* repeat(restore);
        expect(reply.status).toBe(200);
        expect(yield* Effect.promise<unknown>(() => reply.json())).toEqual(
          reopened,
        );
        // The pilot refuses each of these pointers, so the order does too.
        for (const text of [
          "{}",
          fence.text + " ",
          yield* encode({ ...site.state, unexpected: true }),
          yield* encode({ ...first, generation: first.generation - 1 }),
        ]) {
          yield* Effect.promise(() => store.put("release", text));
          expect((yield* submit(operator, closing.pin)).status).toBe(409);
        }
      }),
    ),
  30_000,
);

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
const publish = Effect.fnUntraced(function* (
  site: Site,
  host: CoordinatorRuntime,
) {
  const store = yield* host.bucket;
  const next = yield* Schema.encodeEffect(
    Schema.fromJsonString(Schema.Unknown),
  )(site.state);
  yield* Effect.promise(() => store.put("release", next));
  yield* site.switchPilot(site.earlier, site.applied);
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
        yield* refuseBoth;
        yield* Effect.promise(() => store.put("release", fence.text));
        yield* refuseBoth;
        yield* publish(site, host);
        yield* refuseBoth;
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
        const other = yield* stage(restorePaused, covered);
        expect((yield* approve(other, backup)).status).toBe(200);
        const before = yield* snapshot;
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
        expect(yield* site.run(restorePaused, reopened)).toBe(pin);
        expect(reopening(yield* snapshot)).toEqual(
          outcome === "late-reopening" ? admitted : newest,
        );
        expect(yield* readRelease).toEqual(written);
      }),
    ),
  30_000,
);
