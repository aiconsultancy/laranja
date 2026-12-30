import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";

import {
  readPilotRelease,
  servingState,
} from "../../src/hosts/production-release.ts";
import { encodeFence, State } from "../../src/release/index.ts";
import {
  activate,
  deliverAfterActivate,
  publish,
  attempts,
  backup,
  covered,
  decodeRecord,
  drill,
  execution,
  inspect,
  parties,
  pause,
  reopening,
  requester,
  restore,
  restorePaused,
  type Site,
} from "./approval-site-fixture.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { Environment } from "./environment.ts";
import { approvalKey } from "./handover-approval.ts";
import { OrderDigest } from "./handover-order.ts";
import {
  Authority,
  JournalEntry,
  RecoveryReceipt,
  reconcileKey,
  RollbackRecoveryReceipt,
  rollbackRecoveryKey,
} from "./journal.ts";
import type { CoordinatorRuntime } from "./runtime.ts";
import {
  agent,
  human as operator,
  observer,
  reviewer as approver,
  runner,
  scope,
} from "./signed-fixture.ts";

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

        const intact = Object.entries((yield* snapshot).storage).filter(
          ([key]) => key.startsWith("handover:approval:"),
        );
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
        // Even a backup order cannot continue past contradictory evidence
        // from the original close. Rehearse the second interruption only
        // after independently restoring the intact synthetic decisions.
        const alternate = yield* stage(restore, covered);
        expect((yield* approve(alternate, covered.approver)).status).toBe(409);
        expect((yield* snapshot).storage).toEqual(closing.after.storage);
        yield* site.loadSnapshot({
          ...closing.after.storage,
          ...Object.fromEntries(intact),
          [approvalKey(closed.digest)]: closed,
        });
        const failed = yield* interrupt(covered);
        expect(failed.pin).toBe(alternate);
        expect(execution(failed.after, failed.pin)).toBeUndefined();
        yield* site.pinReceipt(restore);
        // The expiry fault rewrote retained authorities under their original
        // stamps. Inspection must refuse these contradictory decisions.
        const damaged = yield* site.readReceipt(operator, closing.pin);
        expect(damaged.status).toBe(409);
        expect(yield* Effect.promise(() => damaged.text())).toBe("");

        // A later renewal cannot repair the deliberately corrupted history.
        yield* stage(restore);
        expect((yield* approve(closing.pin)).status).toBe(409);
        // Resume from the intact committed decision in this synthetic fixture.
        yield* site.loadSnapshot({
          ...failed.after.storage,
          ...Object.fromEntries(intact),
          [approvalKey(closed.digest)]: closed,
        });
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
        // A later pilot release cannot retain a reopening stamp.
        yield* Effect.promise(() =>
          store.put("release", next, {
            customMetadata: { approval: "foreign" },
          }),
        );
        expect((yield* submit(operator, closing.pin)).status).toBe(409);
        expect((yield* approve(closing.pin)).status).toBe(409);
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

const changedProofs = Effect.fnUntraced(function* (
  storage: Record<string, unknown>,
  target: typeof Target.Type,
) {
  const key = "admit:" + target.operation;
  const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(storage[key]);
  const { input } = entry;
  const { action } = input;
  if (
    (action._tag !== "Request" && action._tag !== "Rollback") ||
    !action.proof
  )
    return yield* Effect.die("Missing signed artifact proof");
  const proof = action.proof;
  const other = "3".repeat(64);
  const patches =
    action._tag === "Request"
      ? [{ generation: input.generation + 1 }, { promotionId: other }]
      : [
          { generation: input.generation },
          { generation: input.generation - 1 },
          { promotionId: "not-a-digest" },
        ];
  return [...patches, { release: other }, { id: other }].map((change) => ({
    [key]: {
      ...entry,
      input: {
        ...input,
        action: { ...action, proof: { ...proof, ...change } },
      },
    },
  }));
});

test(
  "pending and acknowledged rollback after refresh need a feasible dispatch under the same rules",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const report = Effect.gen(function* () {
          const observedAt = yield* Clock.currentTimeMillis;
          yield* site.put(scope + "/observation", {
            observer,
            target: live,
            observedAt,
            healthy: false,
          });
          return observedAt;
        });
        yield* report;
        yield* send(observer, "Observe", live);
        const { plan } = site.applied;
        if (!plan.evidence)
          return yield* Effect.die("Missing imported evidence");
        const rollback = yield* Schema.decodeEffect(Target)({
          ...site.applied,
          operation: "recover",
          generation: live.generation,
          plan: { ...plan, id: plan.evidence },
        });
        const pending = yield* Schema.decodeEffect(Target)({
          ...rollback,
          generation: rollback.generation + 1,
        });
        yield* send(requester, "Rollback", rollback);
        const { post } = site.candidate;
        yield* site.configure({ ...site.staffed, revoked: [requester] });
        const observedAt = yield* report;
        expect(
          (yield* post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        expect(
          (yield* post(
            requester,
            { action: "Deliver", target: rollback },
            scope,
            "3",
          )).status,
        ).toBe(403);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const { storage } = yield* site.snapshot;
        const appliedAt = yield* Clock.currentTimeMillis;
        for (const change of [{ pending }, { applied: pending, appliedAt }]) {
          yield* inspect(site, active, { ...storage, ...change }, 409);
        }
        // A subsequent replacement leaves room for a different version
        // at dispatch. The reader cannot infer the grants in that gap.
        yield* site.configure({ ...site.staffed, revoked: [requester] });
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
      }),
    ),
  30_000,
);

test(
  "a failed observation stays readable through rollback and Restore",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { active, live, send } = yield* deliverAfterActivate(site, host);
        const { applied, put } = site;
        yield* put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: false,
        });
        yield* send(observer, "Observe", live);
        if (!applied.plan.evidence)
          return yield* Effect.die("Missing imported evidence");
        const rollback = yield* Schema.decodeEffect(Target)({
          ...applied,
          operation: "recover",
          generation: live.generation,
          plan: { ...applied.plan, id: applied.plan.evidence },
        });
        yield* send(operator, "Rollback", rollback);
        const waiting = (yield* site.snapshot).storage;
        yield* site.loadSnapshot({
          ...waiting,
          ["admit:" + rollback.operation]: undefined,
        });
        const invalid = yield* site.readReceipt(operator, active);
        expect(invalid.status).toBe(409);
        expect(yield* Effect.promise(() => invalid.text())).toBe("");
        yield* site.loadSnapshot(waiting);
        const restored = yield* Schema.decodeEffect(Target)({
          ...rollback,
          generation: live.generation + 1,
        });
        yield* site.configure({
          ...site.staffed,
          revoked: [operator],
          rollbackRecovery: {
            target: restored,
            successor: requester,
            expires: (yield* Clock.currentTimeMillis) + 60_000,
          },
        });
        expect(
          (yield* site.candidate.recovery(
            requester,
            "ResumeRollback",
            restored,
            "3",
          )).status,
        ).toBe(200);
        const { storage } = yield* site.snapshot;
        const recoveryKey = rollbackRecoveryKey(restored);
        const recovery = yield* Schema.decodeUnknownEffect(
          RollbackRecoveryReceipt,
        )(storage[recoveryKey]);
        const acknowledged = yield* Schema.decodeUnknownEffect(Schema.Natural)(
          storage["appliedAt"],
        );
        const resume = site.candidate.recovery(
          requester,
          "ResumeRollback",
          restored,
          "3",
        );
        expect((yield* resume).status).toBe(200);
        const previousAt = yield* Schema.decodeUnknownEffect(Schema.Natural)(
          waiting["appliedAt"],
        );
        const early = {
          ...waiting,
          [recoveryKey]: { ...recovery, recordedAt: previousAt - 1 },
        };
        yield* site.loadSnapshot(early);
        expect((yield* resume).status).toBe(409);
        yield* site.loadSnapshot({ ...early, pending: restored });
        const held = yield* site.snapshot;
        expect(
          (yield* site.candidate.recovery(
            requester,
            "Reconcile",
            restored,
            "3",
          )).status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(held);
        yield* site.loadSnapshot({
          ...storage,
          [recoveryKey]: { ...recovery, recordedAt: acknowledged + 1 },
        });
        const changed = yield* site.snapshot;
        expect((yield* resume).status).toBe(409);
        expect(yield* site.snapshot).toEqual(changed);
        yield* site.loadSnapshot(storage);
        yield* site.configure(site.staffed);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const conflict = { ...recovery, original: backup };
        yield* site.loadSnapshot({ ...storage, [recoveryKey]: conflict });
        const untouched = yield* site.snapshot;
        expect(
          (yield* site.candidate.recovery(operator, "Reconcile", restored, "3"))
            .status,
        ).toBe(409);
        expect(yield* site.snapshot).toEqual(untouched);
        yield* site.loadSnapshot(storage);
        const replay = site.candidate.recovery(
          operator,
          "Reconcile",
          restored,
          "3",
        );
        expect((yield* replay).status).toBe(200);
        const acknowledgedStorage = (yield* site.snapshot).storage;
        expect((yield* replay).status).toBe(200);
        const key = reconcileKey(restored);
        const receipt = yield* Schema.decodeUnknownEffect(RecoveryReceipt)(
          acknowledgedStorage[key],
        );
        for (const invalid of [
          { ...receipt, acknowledgedAt: acknowledged - 1 },
          {
            ...receipt,
            authority: {
              ...receipt.authority,
              expires: receipt.acknowledgedAt,
            },
          },
          { ...receipt, acknowledgedAt: receipt.authority.expires - 1 },
        ]) {
          yield* site.loadSnapshot({ ...acknowledgedStorage, [key]: invalid });
          const before = yield* site.snapshot;
          expect((yield* replay).status).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        yield* site.loadSnapshot({
          ...acknowledgedStorage,
          [recoveryKey]: conflict,
        });
        expect((yield* replay).status).toBe(409);
        yield* site.loadSnapshot({
          ...acknowledgedStorage,
          [recoveryKey]: { ...recovery, recordedAt: acknowledged + 1 },
        });
        expect((yield* replay).status).toBe(409);
        yield* site.loadSnapshot(storage);
        // A takeover can be recorded before dispatch. A late refresh
        // does not invalidate a successor's freshly authorised retry.
        const observedAt = yield* Clock.currentTimeMillis;
        expect(observedAt).toBeGreaterThan(recovery.recordedAt);
        const observed = yield* Schema.decodeUnknownEffect(JournalEntry)(
          waiting["Observe:" + live.operation],
        );
        // A refresh under the displaced policy has to precede the
        // takeover. A refresh under the takeover policy can follow it.
        for (const [authority, status] of [
          [observed.authority, 409],
          [recovery.authority, 200],
        ] as const) {
          yield* inspect(
            site,
            active,
            {
              ...waiting,
              pending: restored,
              [recoveryKey]: recovery,
              ["refresh:" + live.operation]: {
                target: live,
                observer,
                healthy: false,
                observedAt,
                authority,
              },
            },
            status,
          );
        }
        // A refresh after the nomination was removed cannot be
        // followed by a dispatch under those same replacement rules.
        const current = (yield* site.snapshot).control.find(
          ({ key }) => key === scope + "/rules",
        );
        if (!current) return yield* Effect.die("Missing current policy");
        const refreshed = {
          ...waiting,
          [recoveryKey]: recovery,
          ["refresh:" + live.operation]: {
            target: live,
            observer,
            healthy: false,
            observedAt,
            authority: {
              ...recovery.authority,
              policyVersion: current.version,
            },
          },
        };
        yield* site.loadSnapshot(refreshed);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        yield* site.loadSnapshot({ ...refreshed, pending: restored });
        const blocked = yield* site.readReceipt(operator, active);
        expect(blocked.status).toBe(409);
        expect(yield* Effect.promise(() => blocked.text())).toBe("");
        for (const patch of [
          // The same version cannot still admit the original Admin
          // after the successor took over.
          {
            ["recovery:reconcile:" + restored.operation]: {
              target: restored,
              operator,
              acknowledgedAt: acknowledged,
              authority: recovery.authority,
            },
          },
          { [recoveryKey]: { ...recovery, recordedAt: acknowledged + 1 } },
          { ["admit:" + restored.operation]: undefined },
          ...(yield* changedProofs(storage, restored)),
        ]) {
          yield* site.loadSnapshot({ ...storage, ...patch });
          const denied = yield* site.readReceipt(operator, active);
          expect(denied.status).toBe(409);
          expect(yield* Effect.promise(() => denied.text())).toBe("");
        }
        yield* site.loadSnapshot(storage);
        yield* put(scope + "/observation", {
          observer,
          target: restored,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: true,
        });
        yield* send(observer, "Observe", restored);
        const order = yield* site.run(
          restore,
          {
            epoch: 4,
            writer: "pilot",
            pointer: {
              generation: restored.generation,
              current: restored.plan.release,
              currentEvidence: restored.plan.evidence,
              previous: null,
            },
          },
          parties,
          restored,
        );
        yield* site.pinReceipt(restore, restored);
        expect((yield* site.readReceipt(operator, order)).status).toBe(200);
        const saved = (yield* site.snapshot).storage;
        for (const patch of yield* changedProofs(saved, restored)) {
          yield* site.loadSnapshot({ ...saved, ...patch });
          const denied = yield* site.readReceipt(operator, order);
          expect(denied.status).toBe(409);
          expect(yield* Effect.promise(() => denied.text())).toBe("");
        }
      }),
    ),
  30_000,
);

test.each(["original", "replaced"])(
  "a newer coordinator release interrupted before its Restore write returns to the pilot: %s fence",
  (held) =>
    drill((site, host) =>
      Effect.gen(function* () {
        const {
          approve,
          candidate,
          readRelease,
          snapshot,
          stage,
          state,
          submit,
        } = site;
        const { post, put, target } = candidate;
        const { active, live, send, fence } = yield* deliverAfterActivate(
          site,
          host,
        );
        const waiting = (yield* snapshot).storage;
        yield* put(scope + "/observation", {
          observer,
          target: live,
          observedAt: yield* Clock.currentTimeMillis,
          healthy: true,
        });
        yield* send(observer, "Observe", live);
        const settled = (yield* snapshot).storage;
        const key = "Observe:" + live.operation;
        const refreshKey = "refresh:" + live.operation;
        const observed = yield* Schema.decodeUnknownEffect(JournalEntry)(
          settled[key],
        );
        const { input, authority, receipt: outcome } = observed;
        const { action } = input;
        if (
          !authority ||
          action._tag !== "Observe" ||
          action.observedAt === undefined
        )
          return yield* Effect.die("Missing signed Observe");
        const idle = yield* Schema.decodeUnknownEffect(
          Environment.definition.state.cases.idle,
        )(settled["state"]);
        const start = "Start:" + live.operation;
        const entry = yield* Schema.decodeUnknownEffect(JournalEntry)(
          settled[start],
        );
        const activation = yield* decodeRecord(
          settled["handover:execution:" + active],
        );
        const failed = {
          ...observed,
          input: { ...input, action: { ...action, healthy: false } },
          receipt: { ...outcome, result: "failed" },
        };
        for (const patch of [
          { [key]: undefined },
          { [key]: failed },
          ...(yield* changedProofs(settled, live)),
          { [start]: undefined },
          {
            [start]: {
              ...entry,
              authority: { ...entry.authority, expires: activation.approvedAt },
            },
          },
          { state: waiting["state"] },
          { state: { ...idle, previous: undefined } },
          { state: { ...idle, failed: true } },
          ...[runner, agent, approver, operator].map((actor) => ({
            [key]: { ...observed, input: { ...input, actor } },
          })),
        ]) {
          yield* site.loadSnapshot({ ...settled, ...patch });
          const refused = yield* site.readReceipt(operator, active);
          expect(refused.status).toBe(409);
          expect(yield* Effect.promise(() => refused.text())).toBe("");
        }
        yield* site.loadSnapshot(settled);
        const observedAt = yield* Clock.currentTimeMillis;
        yield* put(scope + "/observation", {
          observer,
          target: live,
          observedAt,
          healthy: true,
        });
        expect(
          (yield* post(
            observer,
            { target: live, observedAt },
            scope,
            "3",
            "/_observation",
          )).status,
        ).toBe(200);
        expect((yield* site.readReceipt(operator, active)).status).toBe(200);
        const store = yield* host.bucket;
        yield* site.stageBundle(target.plan.release, candidate.html);
        yield* Effect.promise(() =>
          store.put("verified/" + target.plan.evidence, candidate.bytes),
        );

        // SQLite commits Restore at the new generation. R2 never gets the write.
        const pin = yield* stage(restore, parties, live);
        expect((yield* approve(pin)).status).toBe(200);
        yield* put(scope + "/approval-fault", "fail-reopening");
        expect((yield* submit(operator, pin)).status).not.toBe(200);
        const control = yield* host.control;
        yield* Effect.promise(() => control.delete(scope + "/approval-fault"));
        const { provider, storage } = yield* snapshot;
        expect(storage["handover:fence"]).toMatchObject({ epoch: 4 });
        yield* site.pinReceipt(restore, live);
        const read = yield* site.readReceipt(operator, pin);
        expect(read.status).toBe(200);
        const answer = yield* Effect.promise<unknown>(() => read.json());
        expect(answer).toMatchObject({
          receipt: storage["handover:receipt:" + restore.epoch],
        });
        // Restoring an advanced target requires an acknowledgement and
        // a healthy observation during coordinator ownership. An approval
        // that ended before either event cannot have admitted Restore.
        const since = yield* Schema.decodeUnknownEffect(Schema.Natural)(
          storage["appliedAt"],
        );
        const admission = yield* decodeRecord(
          storage["handover:execution:" + pin],
        );
        const expired = {
          ...admission,
          approvedAt: since - 1,
          authority: { ...admission.authority, expires: since },
        };
        const refresh = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            ...Report.fields,
            authority: Authority,
          }),
        )(storage[refreshKey]);
        for (const patch of [
          { appliedAt: undefined },
          { appliedAt: since + 60_000 },
          { appliedAt: 0 },
          { [key]: undefined },
          {
            [key]: {
              ...observed,
              input: { ...input, action: { ...action, observedAt: since - 1 } },
            },
          },
          {
            [key]: {
              ...observed,
              authority: { ...authority, expires: action.observedAt },
            },
          },
          {
            [refreshKey]: {
              ...refresh,
              authority: { ...refresh.authority, expires: observedAt },
            },
          },
          // Restore used the original policy. A later refresh could not
          // have used a replacement and then returned to that version.
          {
            [refreshKey]: {
              ...refresh,
              authority: { ...refresh.authority, policyVersion: "changed" },
            },
          },
          { [refreshKey]: { ...refresh, observer: runner } },
          { [refreshKey]: { ...refresh, observedAt: observedAt + 60_000 } },
          {
            ["handover:execution:" + pin]: expired,
            ["handover:approval:" + pin]: expired,
            "handover:reopening-attempts": undefined,
          },
        ]) {
          yield* site.loadSnapshot({ ...storage, ...patch });
          const initial = yield* snapshot;
          const refused = yield* site.readReceipt(operator, pin);
          expect(refused.status).toBe(409);
          expect(yield* Effect.promise(() => refused.text())).toBe("");
          expect(yield* snapshot).toEqual(initial);
        }
        yield* site.loadSnapshot(storage);
        const { receipt } = yield* Schema.decodeUnknownEffect(
          Schema.Struct({
            receipt: Schema.Struct({
              fence: Schema.Struct({ pointer: State }),
            }),
          }),
        )(answer);
        const { pointer } = receipt.fence;
        expect(pointer).toMatchObject({
          generation: live.generation,
          current: live.plan.release,
          currentEvidence: live.plan.evidence,
        });
        expect(provider).toMatchObject({ target: live });
        // The fence from Pause still holds, and serves, the older release.
        expect(yield* readRelease).toEqual(fence);
        expect(yield* servingState(store)).toEqual(state);
        const current =
          (yield* Schema.encodeEffect(Schema.fromJsonString(State))(pointer)) +
          "\n";

        if (held === "original") {
          const response = yield* submit(operator, pin);
          expect(response.status).toBe(200);
          expect(yield* Effect.promise<unknown>(() => response.json())).toEqual(
            {
              epoch: 4,
              writer: "pilot",
              pointer,
            },
          );
        } else {
          // Wrapping that older pointer again strands the order. The documented
          // manual write returns the current release, not the wrapped one.
          const stale = yield* encodeFence("recovery-1", state);
          const { etag } = yield* Effect.promise(() =>
            store.put("release", stale),
          );
          expect((yield* submit(operator, pin)).status).toBe(409);
          const write = Effect.promise(() =>
            store.put("release", current, { onlyIf: { etagMatches: etag } }),
          );
          expect(yield* write).not.toBeNull();
          expect(yield* write).toBeNull();
        }
        expect((yield* readRelease).text).toBe(current);
        expect(yield* readPilotRelease(store)).toMatchObject({
          state: pointer,
        });
      }),
    ),
  30_000,
);
