import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import { encodeFence } from "../../src/release/index.ts";
import {
  activate,
  backup,
  covered,
  decodeRecord,
  drill,
  execution,
  parties,
  pause,
  requester,
  restore,
  restorePaused,
  staff,
  unsignedImport,
  withoutApprovals,
} from "./approval-site-fixture.ts";
import { Target } from "./delivery.ts";
import {
  approvalKey,
  HandoverApproval,
  currentApproval,
} from "./handover-approval.ts";
import { ApprovalReceipt, OrderDigest } from "./handover-order.ts";
import { Rules } from "./permissions.ts";
import { expectStaged } from "./pilot-fixture.ts";
import { type StoredClose } from "./restore-close.ts";
import {
  agent,
  human as operator,
  observer,
  reviewer as approver,
  runner,
  scope,
} from "./signed-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type ApprovalContract = [
  Has<"HandoverOrderDigest", typeof HandoverApproval.Type.digest>,
  Has<"HandoverOrderDigest", typeof ApprovalReceipt.Type.order>,
  Has<
    "HandoverOrderDigest",
    Exclude<typeof StoredClose.Type, string>["digest"]
  >,
];

test("order digests are validated once and shared by the coordinator and relays", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const digest = OrderDigest.make("a1".repeat(32));
      expect(
        yield* Schema.decodeEffect(OrderDigest)(
          yield* Schema.encodeEffect(OrderDigest)(digest),
        ),
      ).toBe(digest);
      for (const invalid of ["", "a".repeat(63), "A".repeat(64), digest + "\n"])
        expect(Schema.is(OrderDigest)(invalid)).toBe(false);
    }),
  ));

test("a stored approval holds only for its exact order, granted parties and unexpired authority", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const now = 1_000;
      const later = 9_000;
      const target = yield* Schema.decodeEffect(Target)({
        scope,
        operation: "earlier",
        generation: 16,
        plan: {
          kind: "static",
          id: "d".repeat(64),
          release: "a".repeat(64),
          evidence: "b".repeat(64),
        },
      });
      const decodeRules = Schema.decodeEffect(Rules);
      const base: typeof Rules.Encoded = {
        scope,
        policy: {
          issuer: "https://coordinator-trial.cloudflareaccess.com",
          audience: "a".repeat(64),
          runner,
          members: [
            { principal: operator, team: "ops" },
            { principal: approver, team: "build" },
          ],
          grants: [
            { team: "ops", production: "Admin", preview: "Admin" },
            { team: "build", production: null, preview: "Developer" },
          ],
        },
        observer,
        revoked: [],
        expiries: [
          { principal: operator, expires: later },
          { principal: approver, expires: later },
        ],
        delegations: [],
      };
      const staffed = staff(base, later);
      const rules = yield* decodeRules(staffed);
      const digest = OrderDigest.make("c".repeat(64));
      const approval = yield* Schema.decodeEffect(HandoverApproval)({
        digest,
        order: {
          operator,
          instruction: { _tag: "Pause", scope, epoch: 1 },
          target,
          approval: parties,
        },
        authority: { policyVersion: "rules-1", expires: 5_000 },
        approvedAt: now,
      });
      const { order, authority } = approval;
      const checked = { digest, order, session: { rules, authority } };
      const holds = (
        next: Partial<Parameters<typeof currentApproval>[1]> = {},
        saved: unknown = approval,
        at = now,
      ) => {
        const values = new Map([[approvalKey(digest), saved]]);
        return (
          currentApproval(
            { get: (key: string) => values.get(key) },
            { ...checked, ...next },
            at,
          ) !== undefined
        );
      };
      expect(holds()).toBe(true);
      expect(holds({}, approval, now - 1)).toBe(false);
      expect(holds({}, approval, authority.expires - 1)).toBe(true);
      expect(holds({}, approval, authority.expires)).toBe(false);
      const renewed = yield* Schema.decodeEffect(HandoverApproval)({
        ...approval,
        authority: { ...authority, policyVersion: "rules-2" },
      });
      expect(holds({}, renewed)).toBe(false);

      for (const change of [
        { revoked: [approver] },
        { revoked: [requester] },
        ...[approver, requester].map((principal) => ({
          expiries: staffed.expiries.map((row) =>
            row.principal === principal ? { ...row, expires: now } : row,
          ),
        })),
        {
          policy: {
            ...staffed.policy,
            members: [
              ...staffed.policy.members,
              { principal: approver, team: "ops" },
            ],
          },
        },
      ]) {
        const session = {
          rules: yield* decodeRules({ ...staffed, ...change }),
          authority,
        };
        expect(holds({ session })).toBe(false);
      }

      const { approval: _, ...earlierForm } = order;
      expect(holds({ order: earlierForm })).toBe(false);
      for (const change of [
        { operator: requester },
        { instruction: { ...pause, epoch: 2 } },
        { instruction: { ...pause, _tag: "Restore" } },
        { target: { ...target, generation: 17 } },
        { approval: { requester: operator, approver } },
        { approval: { requester, approver: backup } },
      ]) {
        const other = yield* Schema.decodeUnknownEffect(
          HandoverApproval.fields.order,
        )({ ...order, ...change });
        expect(holds({ order: other })).toBe(false);
      }

      const alone = yield* Schema.decodeEffect(HandoverApproval)({
        ...approval,
        order: { ...order, operator: approver },
      });
      expect(holds({ order: alone.order }, alone)).toBe(false);

      const otherDigest = OrderDigest.make("e".repeat(64));
      expect(holds({ digest: otherDigest })).toBe(false);
      const { authority: _authority, ...unsigned } = approval;
      for (const malformed of [
        null,
        "approved",
        unsigned,
        { ...approval, digest: otherDigest },
        { ...approval, unexpected: true },
        { ...approval, order: earlierForm },
        { ...approval, authority: { ...authority, expires: "5000" } },
        {
          ...approval,
          authority: {
            ...authority,
            delegation: {
              id: "delegate",
              delegator: operator,
              agent,
              team: "build",
              operation: target.operation,
              generation: target.generation,
              plan: target.plan,
              expires: later,
            },
          },
        },
      ])
        expect(holds({}, malformed)).toBe(false);
    }),
  ));

test(
  "an approval records the decision, survives restart and changes nothing else",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, configure, snapshot, stage, staffed } = site;
        const pin = yield* stage(pause);
        const key = approvalKey(OrderDigest.make(pin));
        const decide = Effect.gen(function* () {
          const before = yield* snapshot;
          const response = yield* approve(pin);
          expect(response.status).toBe(200);
          expect(response.headers.get("Cache-Control")).toBe("no-store");
          const receipt = yield* Schema.decodeUnknownEffect(ApprovalReceipt)(
            yield* Effect.promise<unknown>(() => response.json()),
            { onExcessProperty: "error" },
          );
          expect(receipt).toMatchObject({
            order: pin,
            step: "Pause",
            approver,
          });
          const after = yield* snapshot;
          expect(withoutApprovals(after)).toEqual(withoutApprovals(before));
          expect(
            Object.keys(after.storage).filter((name) =>
              name.startsWith("handover:approval:"),
            ),
          ).toEqual([key]);
          const saved = yield* Schema.decodeUnknownEffect(HandoverApproval)(
            after.storage[key],
          );
          expect(after.storage[key]).toEqual({
            digest: pin,
            order: {
              operator,
              instruction: pause,
              target: site.earlier,
              approval: parties,
            },
            authority: {
              policyVersion: after.control.find(
                (record) => record.key === scope + "/rules",
              )?.version,
              expires: receipt.expires,
            },
            approvedAt: saved.approvedAt,
          });
          return saved;
        });
        const first = yield* decide;
        yield* host.restart;
        const repeated = yield* decide;
        expect(repeated.approvedAt).toBeGreaterThan(first.approvedAt);
        expect(repeated.authority.policyVersion).toBe(
          first.authority.policyVersion,
        );
        yield* configure(staffed);
        const renewed = yield* decide;
        expect(renewed.authority.policyVersion).not.toBe(
          first.authority.policyVersion,
        );
      }),
    ),
  30_000,
);

test.each(["rewind", "same time with different authority"])(
  "Pause renewal preserves inspection and Activate across restart (%s)",
  (fault) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        const pin = yield* site.stage(pause);
        const at = (yield* Clock.currentTimeMillis) + 60_000;
        const exp = Math.floor(at / 1000) + 300;
        const { time } = site;
        const approve = (when: number, expiry: number) =>
          site.approveAt(pin, approver, when, expiry);
        expect(yield* approve(at, exp)).toBe(200);
        yield* time(at);
        expect((yield* site.submit(operator, pin)).status).toBe(200);
        yield* site.pinReceipt(pause);
        yield* host.restart;
        const before = yield* site.snapshot;
        expect(yield* approve(at, exp)).toBe(200);
        const stale = fault === "rewind" ? at - 1 : at;
        expect(yield* approve(stale, exp + 1)).toBe(409);
        expect(yield* site.snapshot).toEqual(before);
        yield* time(at);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(200);
        // Even a missing approval cannot erase the execution's lower bound.
        const key = approvalKey(OrderDigest.make(pin));
        const { [key]: _, ...missing } = before.storage;
        yield* site.loadSnapshot(missing);
        expect(yield* approve(stale, exp + 1)).toBe(409);
        expect((yield* site.snapshot).storage).toEqual(missing);
        for (const damaged of [key, "handover:execution:" + pin]) {
          const corrupt = {
            ...before.storage,
            [damaged]: { unexpected: true },
          };
          yield* site.loadSnapshot(corrupt);
          expect(yield* approve(at + 1, exp + 1)).toBe(409);
          expect((yield* site.snapshot).storage).toEqual(corrupt);
        }
        yield* site.loadSnapshot(before.storage);
        expect(yield* approve(at + 1, exp + 1)).toBe(200);
        const after = yield* site.snapshot;
        expect(after.storage[key]).toMatchObject({ approvedAt: at + 1 });
        expect(yield* approve(at, exp)).toBe(409);
        expect(yield* site.snapshot).toEqual(after);
        expect(execution(after, pin)).toEqual(execution(before, pin));
        yield* time(at + 2);
        expect((yield* site.readReceipt(operator, pin)).status).toBe(200);
        const next = yield* site.stage(activate);
        yield* time(at + 3);
        expect((yield* site.approve(next)).status).toBe(200);
        yield* time(at + 4);
        expect((yield* site.submit(operator, next)).status).toBe(200);
      }),
    ),
  30_000,
);

test.each(["attempted", "renewed attempt", "confirmed"])(
  "backup Restore renewal respects every retained stamp after approval loss (%s)",
  (state) =>
    drill((site, host) =>
      Effect.gen(function* () {
        yield* site.importPilot;
        yield* site.run(pause, site.paused);
        const original = yield* site.stage(restorePaused);
        expect((yield* site.approve(original)).status).toBe(200);
        const fault = scope + "/approval-fault";
        yield* site.put(fault, "fail-reopening");
        expect((yield* site.submit(operator, original)).status).toBe(409);
        const pin = yield* site.stage(restorePaused, covered);
        const at = (yield* Clock.currentTimeMillis) + 60_000;
        const exp = Math.floor(at / 1000) + 300;
        const approve = (when: number, expiry: number) =>
          site.approveAt(pin, backup, when, expiry);
        if (state === "renewed attempt") {
          expect(yield* approve(at - 2, exp)).toBe(200);
          yield* site.time(at - 2);
          expect((yield* site.submit(operator, pin)).status).toBe(409);
        }
        expect(yield* approve(at, exp)).toBe(200);
        const control = yield* host.control;
        if (state === "confirmed")
          yield* Effect.promise(() => control.delete(fault));
        else yield* site.put(fault, "lose-reopening");
        yield* site.time(at);
        expect((yield* site.submit(operator, pin)).status).toBe(
          state === "confirmed" ? 200 : 409,
        );
        yield* Effect.promise(() => control.delete(fault));
        yield* site.pinReceipt(restorePaused);
        const snapshot = yield* site.snapshot;
        expect(execution(snapshot, pin)).toBeUndefined();
        const key = approvalKey(OrderDigest.make(pin));
        const { [key]: saved, ...missing } = snapshot.storage;
        const reopening =
          state === "confirmed"
            ? "handover:reopening"
            : "handover:reopening-attempts";
        for (const damaged of [key, reopening]) {
          const corrupt = {
            ...snapshot.storage,
            [damaged]: { unexpected: true },
          };
          yield* site.loadSnapshot(corrupt);
          expect(yield* approve(at + 1, exp + 1)).toBe(409);
          expect((yield* site.snapshot).storage).toEqual(corrupt);
        }
        yield* site.loadSnapshot(missing);
        yield* host.restart;
        const before = yield* site.snapshot;
        for (const when of [at - 1, at]) {
          expect(yield* approve(when, exp + 1)).toBe(409);
          expect(yield* site.snapshot).toEqual(before);
        }
        expect(yield* approve(at, exp)).toBe(200);
        expect((yield* site.snapshot).storage[key]).toEqual(saved);
        yield* site.time(at + 1);
        expect((yield* site.readReceipt(operator, original)).status).toBe(
          state === "renewed attempt" ? 409 : 200,
        );
        expect(yield* approve(at + 2, exp + 1)).toBe(200);
        yield* site.time(at + 3);
        const response = yield* site.readReceipt(operator, original);
        expect(response.status).toBe(409);
        expect(
          yield* Effect.promise<unknown>(() => response.json()),
        ).toMatchObject({
          reopeningEvidence: "unverified",
        });
        const bucket = yield* host.bucket;
        const pilot = yield* site.readRelease;
        yield* Effect.promise(() =>
          bucket.put("release", pilot.text, {
            customMetadata: { approval: "foreign" },
          }),
        );
        yield* site.time(at + 4);
        const conflict = yield* site.readReceipt(operator, original);
        expect(conflict.status).toBe(409);
        expect(yield* Effect.promise(() => conflict.text())).toBe("");
      }),
    ),
  30_000,
);

test(
  "a step without a separate, eligible approver changes nothing",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const { configure, expectRefused, stage, staffed } = site;
        const { policy } = staffed;
        yield* site.importPilot;
        yield* expectRefused(yield* stage(pause, null), [approver, operator]);
        // The approver must be able to trust the text. Refuse a repeated key
        // whose first value is not the one that would run.
        const order = { operator, instruction: pause, target: site.earlier };
        const { approve, snapshot, submit } = site;
        const text = yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )({ ...order, approval: parties });
        for (const unclear of [
          text + "\n",
          text.replace('"instruction":', '"instruction":null,"instruction":'),
        ]) {
          const pin = yield* site.stageText(unclear);
          const before = yield* snapshot;
          expect((yield* approve(pin)).status).toBe(409);
          expect((yield* submit(operator, pin)).status).toBe(403);
          expect(yield* snapshot).toEqual(before);
        }
        // Naming an approver, or a decision by anybody else, is not approval.
        yield* expectRefused(yield* stage(pause), [
          operator,
          requester,
          backup,
          agent,
        ]);

        const delegation = {
          id: "delegate",
          delegator: operator,
          agent,
          team: "build",
          operation: site.earlier.operation,
          generation: site.earlier.generation,
          plan: site.earlier.plan,
          expires: (yield* Clock.currentTimeMillis) + 600_000,
        };
        for (const { named, rules } of [
          { named: { requester, approver: operator } },
          { named: { requester: approver, approver } },
          { named: { requester: backup, approver } },
          {
            named: { requester: operator, approver: requester },
            rules: { policy: { ...policy, verifiers: [requester] } },
          },
          {
            named: { requester, approver: agent },
            rules: {
              policy: { ...policy, verifiers: [agent] },
              delegations: [delegation],
            },
          },
          { named: { requester, approver: runner } },
          { named: { requester, approver: observer } },
          {
            named: parties,
            rules: { policy: { ...policy, runner: approver } },
          },
          { named: parties, rules: { observer: approver } },
          {
            named: { requester: agent, approver },
            rules: { delegations: [delegation] },
          },
          {
            named: { requester: agent, approver },
            rules: {
              revoked: [agent],
              policy: {
                ...policy,
                members: [...policy.members, { principal: agent, team: "ops" }],
              },
            },
          },
        ]) {
          yield* configure({ ...staffed, ...rules });
          yield* expectRefused(yield* stage(pause, named), [named.approver]);
        }
      }),
    ),
  30_000,
);

test(
  "an approval never covers a changed order or outlives its people and rules",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const {
          approve,
          configure,
          expectRefused,
          snapshot,
          stage,
          staffed,
          submit,
        } = site;
        yield* site.importPilot;
        const pin = yield* stage(pause);
        expect((yield* approve(pin)).status).toBe(200);
        for (const { instruction, target, named } of [
          { instruction: activate },
          { instruction: { ...pause, epoch: 2 } },
          { instruction: { ...restore, epoch: 1 } },
          { instruction: pause, target: site.applied },
          { instruction: pause, named: { requester: operator, approver } },
          { instruction: pause, named: { requester, approver: backup } },
        ])
          yield* expectRefused(yield* stage(instruction, named, target));
        // CONTROL now holds the last of those orders, not the approved one.
        const rewritten = yield* snapshot;
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* approve(pin, backup)).status).toBe(409);
        expect(yield* snapshot).toEqual(rewritten);

        const expired = (principal: string) => ({
          expiries: staffed.expiries.map((row) =>
            row.principal === principal ? { ...row, expires: 1 } : row,
          ),
        });
        expect(yield* stage(pause)).toBe(pin);
        for (const change of [
          { revoked: [approver] },
          { revoked: [requester] },
          expired(approver),
          expired(requester),
        ]) {
          yield* configure({ ...staffed, ...change });
          yield* expectRefused(pin, [approver]);
        }
        // Even identical rules are a new version, so the approval has lapsed.
        yield* configure(staffed);
        yield* expectRefused(pin);

        expect(yield* site.run(pause, site.paused)).toBe(pin);
      }),
    ),
  30_000,
);

test(
  "an approval that lapses during a step stops it until the approver renews the order",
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
        const fault = scope + "/approval-fault";
        const submitDuring = Effect.fnUntraced(function* (
          pin: string,
          damage: "expire" | "corrupt",
          who: string = approver,
        ) {
          expect((yield* approve(pin, who)).status).toBe(200);
          yield* put(fault, damage);
          const before = withoutApprovals(yield* snapshot);
          expect((yield* submit(operator, pin)).status).toBe(403);
          expect(withoutApprovals(yield* snapshot)).toEqual(before);
          const control = yield* host.control;
          yield* Effect.promise(() => control.delete(fault));
          expect((yield* submit(operator, pin)).status).toBe(403);
        });
        const importPin = yield* stage(site.importOrder);
        yield* submitDuring(importPin, "expire");
        // The approver replaces an unreadable approval and the order proceeds.
        yield* submitDuring(importPin, "corrupt");
        expect(yield* site.importPilot).toBe(importPin);
        const pin = yield* stage(pause);
        yield* submitDuring(pin, "expire");

        // Reconstruct the durable checkpoint after the conditional R2 write and
        // before the SQLite transition.
        const store = yield* host.bucket;
        const marker = yield* encodeFence(site.firstVersion, first);
        const checkpoint = yield* Effect.promise(() =>
          store.put("release", marker, {
            onlyIf: { etagMatches: site.firstEtag },
          }),
        );
        if (!checkpoint)
          return yield* Effect.die("Pause checkpoint write lost");
        const fence = { text: marker, version: checkpoint.version };
        yield* host.restart;
        yield* submitDuring(pin, "expire");
        yield* configure({ ...staffed, revoked: [approver] });
        expect((yield* approve(pin)).status).toBe(403);
        expect((yield* submit(operator, pin)).status).toBe(403);
        yield* configure(staffed);
        expect((yield* submit(operator, pin)).status).toBe(403);
        const { storage } = yield* snapshot;
        expect(storage["handover:fence"]).toBeUndefined();
        expect(yield* readRelease).toEqual(fence);
        expect(yield* site.run(pause, site.paused)).toBe(pin);
        expect(yield* readRelease).toEqual(fence);
        yield* submitDuring(yield* stage(activate), "expire");

        yield* submitDuring(yield* stage(restorePaused), "expire");
        expect(yield* readRelease).toEqual(fence);
        yield* site.run(restorePaused, {
          epoch: 3,
          writer: "pilot",
          pointer: first,
        });
        expect((yield* readRelease).text).toBe(site.bytes + "\n");
      }),
    ),
  30_000,
);

const expiryCases = [
  operator,
  requester,
  approver,
  "operator session",
  "approver session",
].flatMap(
  (who) =>
    [
      [who, pause],
      [who, activate],
    ] as const,
);
test.each(expiryCases)(
  "expiry of %s before the first write blocks %o",
  (expires, step) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const exp = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 60;
        const at = exp * 1000;
        yield* site.configure({
          ...site.staffed,
          expiries: site.staffed.expiries.map((row) =>
            row.principal === expires ? { ...row, expires: at } : row,
          ),
        });
        yield* site.importPilot;
        if (step === activate) yield* site.run(pause, site.paused);
        const order = yield* site.stage(step);
        const signed = Effect.fnUntraced(function* (
          who: string,
          path: string,
          short: boolean,
        ) {
          return yield* host.request(
            scope,
            new Request("https://coordinator.test" + path, {
              method: "POST",
              headers: {
                "X-Laranja-Order": order,
                "Cf-Access-Jwt-Assertion": yield* keys.token(
                  who,
                  short ? { exp } : {},
                ),
              },
            }),
          );
        });
        expect(
          (yield* signed(
            approver,
            "/_handover-approval",
            expires === "approver session",
          )).status,
        ).toBe(200);
        const before = yield* site.snapshot;
        yield* site.put(scope + "/fixture-time", { phase: "commit", at });
        expect(
          (yield* signed(
            operator,
            "/_handover",
            expires === "operator session",
          )).status,
        ).toBe(403);
        yield* host.restart;
        expect(yield* site.snapshot).toEqual(before);
        yield* site.put(scope + "/fixture-time", {
          phase: "commit",
          at: at - 1,
        });
        expect(
          (yield* signed(
            operator,
            "/_handover",
            expires === "operator session",
          )).status,
        ).toBe(200);
      }),
    ),
  30_000,
);

test(
  "Import, Pause and Restore retain their prior gate on commit expiry",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        for (const step of [site.importOrder, pause, restorePaused]) {
          const pin = yield* site.stage(step);
          const at = site.candidate.active.receipt.expires;
          const unsigned = yield* site.snapshot;
          yield* site.put(scope + "/fixture-time", { phase: "commit", at });
          expect((yield* site.approve(pin)).status).toBe(403);
          expect(yield* site.snapshot).toEqual(unsigned);
          expect((yield* site.approve(pin)).status).toBe(200);
          const before = yield* site.snapshot;
          yield* site.put(scope + "/fixture-time", { phase: "commit", at });
          expect((yield* site.submit(operator, pin)).status).toBe(403);
          yield* host.restart;
          expect(yield* site.snapshot).toEqual(before);
          if (step === pause) {
            // A second expiry can occur after R2 accepted the fence.
            yield* site.put(scope + "/fixture-time", { phase: "second", at });
            expect((yield* site.submit(operator, pin)).status).toBe(403);
            yield* host.restart;
            expect((yield* site.snapshot).storage).toEqual(before.storage);
            expect((yield* site.readRelease).text).toBe(
              yield* encodeFence(site.firstVersion, site.first),
            );
          }
          if (step === restorePaused) {
            yield* site.put(scope + "/fixture-time", { phase: "second", at });
            expect((yield* site.submit(operator, pin)).status).toBe(403);
            const closed = yield* site.snapshot;
            expect(closed.store).toEqual(before.store);
            expect(closed.storage["handover:fence"]).toMatchObject({
              phase: "restored",
            });
            expect(
              closed.storage["handover:reopening-attempts"],
            ).toBeUndefined();
          }
          expect((yield* site.submit(operator, pin)).status).toBe(200);
        }
      }),
    ),
  30_000,
);

test(
  "rules replaced while Pause is being admitted leave the pilot fenced with no writer",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const { approve, first, put, readRelease, snapshot, stage, submit } =
          site;
        yield* site.importPilot;
        const pin = yield* stage(pause);
        expect((yield* approve(pin)).status).toBe(200);
        yield* put(scope + "/approval-fault", "replace-rules");
        const before = yield* snapshot;
        expect((yield* submit(operator, pin)).status).toBe(403);
        // R2 cannot make the pointer write depend on the rules. The admitted
        // fence lands, and the next check stops the SQLite transition.
        expect((yield* snapshot).storage).toEqual(before.storage);
        const marker = yield* encodeFence(site.firstVersion, first);
        expect((yield* readRelease).text).toBe(marker);
        expect((yield* submit(operator, pin)).status).toBe(403);
        expect(yield* site.run(pause, site.paused)).toBe(pin);
        expect((yield* readRelease).text).toBe(marker);
      }),
    ),
  30_000,
);

test(
  "one approval stages one source and a changed source needs a fresh approval",
  () =>
    drill((site, host) =>
      Effect.gen(function* () {
        const { approve, readImport, snapshot, submit } = site;
        const pin = yield* site.importPilot;
        const staged = yield* snapshot;
        const used = yield* decodeRecord(execution(staged, pin));
        expect((yield* submit(operator, pin)).status).toBe(200);
        expect(yield* snapshot).toEqual(staged);
        // The same bytes keep their ETag but become a new R2 version.
        const store = yield* host.bucket;
        const rewrite = yield* Effect.promise(() =>
          store.put("release", site.bytes),
        );
        expect(rewrite.etag).toBe(site.firstEtag);
        expect(rewrite.version).not.toBe(site.firstVersion);
        const rewritten = yield* snapshot;
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* readImport(operator, pin)).status).toBe(409);
        expect(yield* snapshot).toEqual(rewritten);
        // An older writer could have accepted this renewal after a rewind.
        const key = approvalKey(OrderDigest.make(pin));
        yield* site.loadSnapshot({
          ...rewritten.storage,
          [key]: { ...used, approvedAt: used.approvedAt - 1 },
        });
        yield* host.restart;
        const damaged = yield* snapshot;
        expect((yield* submit(operator, pin)).status).toBe(409);
        expect((yield* approve(pin)).status).toBe(409);
        expect(yield* snapshot).toEqual(damaged);
        yield* site.loadSnapshot(rewritten.storage);
        expect((yield* approve(pin)).status).toBe(200);
        expect((yield* submit(operator, pin)).status).toBe(200);
        yield* expectStaged(yield* readImport(operator, pin), true, pin);
        const renewed = yield* decodeRecord(execution(yield* snapshot, pin));
        expect(renewed.approvedAt).toBeGreaterThan(used.approvedAt);
        // Same digest, different execution. Recovery may have kept the older row.
        yield* site.loadSnapshot({
          ...(yield* snapshot).storage,
          ["handover:execution:" + pin]: used,
        });
        expect((yield* readImport(operator, pin)).status).toBe(409);
      }),
    ),
  30_000,
);

test.each(["Pause", "Activate", "Restore"])(
  "a lost %s reply is recovered by repeating the same approved order",
  (lost) =>
    drill((site, host, keys) =>
      Effect.gen(function* () {
        const { approve, expectRefused, first, readRelease, snapshot } = site;
        yield* site.importPilot;
        const marker = yield* encodeFence(site.firstVersion, first);
        const steps = [
          { instruction: pause, receipt: site.paused, release: marker },
          {
            instruction: activate,
            receipt: { epoch: 3, writer: "coordinator", pointer: first },
            release: marker,
          },
          {
            instruction: restore,
            receipt: { epoch: 4, writer: "pilot", pointer: first },
            release: site.bytes + "\n",
          },
        ];
        const index = steps.findIndex(
          ({ instruction }) => instruction._tag === lost,
        );
        for (const { instruction, receipt } of steps.slice(0, index))
          yield* site.run(instruction, receipt);
        const step = steps[index];
        if (!step) return yield* Effect.die("Unknown step");

        const orderDigest = yield* site.stage(step.instruction);
        yield* expectRefused(orderDigest);
        expect((yield* approve(orderDigest)).status).toBe(200);
        const before = yield* snapshot;
        const previous = yield* readRelease;
        const origin = "https://pilot.example.test";
        const expose = host.restartWithRelay({
          channel: "admin",
          origin,
          orderDigest,
        });
        const send = host.operatorRequest(origin + "/p/coordinator-admin", {
          "Cf-Access-Jwt-Assertion": yield* keys.token(operator),
          "Content-Length": "0",
          "X-Laranja-Order": orderDigest,
        });
        yield* expose;
        // Let the real relay finish, then drop the reply at the client.
        const { body: unobserved, status } = yield* send;
        expect(status).toBe(200);
        if (unobserved) yield* Effect.promise(() => unobserved.cancel());
        yield* expose;

        const settled = yield* snapshot;
        const fenceKey = "handover:fence";
        expect(before.storage[fenceKey] ?? { epoch: 1 }).toMatchObject({
          epoch: step.instruction.epoch,
        });
        expect(settled.storage[fenceKey]).toMatchObject({
          epoch: step.instruction.epoch + 1,
        });
        const { text, version } = yield* readRelease;
        expect(text).toBe(step.release);
        expect(version === previous.version).toBe(text === previous.text);
        const others = ({ store }: typeof settled) =>
          store.filter(({ key }) => key !== "release");
        expect(others(settled)).toEqual(others(before));
        expect(settled.control).toEqual(before.control);
        expect(settled.provider).toEqual(before.provider);
        for (let repeat = 0; repeat < 2; repeat++) {
          const reply = yield* send;
          expect(reply.status).toBe(200);
          expect(yield* Effect.promise<unknown>(() => reply.json())).toEqual(
            step.receipt,
          );
        }
        expect(yield* snapshot).toEqual(settled);
      }),
    ),
  30_000,
);

test(
  "an order issued without approval fields can be inspected but never executed",
  () =>
    drill((site) =>
      Effect.gen(function* () {
        const { approve, readImport, snapshot, stage, submit } = site;
        const issued = yield* stage(site.importOrder, null);
        const inspectOnly = Effect.fnUntraced(function* (staged: boolean) {
          const before = yield* snapshot;
          yield* expectStaged(
            yield* readImport(operator, issued),
            staged,
            issued,
            "legacy",
          );
          expect((yield* approve(issued)).status).toBe(403);
          expect((yield* submit(operator, issued)).status).toBe(403);
          yield* expectStaged(
            yield* readImport(operator, issued),
            staged,
            issued,
            "legacy",
          );
          expect(yield* snapshot).toEqual(before);
        });
        yield* inspectOnly(false);
        const named = yield* stage(site.importOrder);
        expect(named).not.toBe(issued);
        yield* expectStaged(yield* readImport(operator, named), false, named);
        yield* site.importPilot;
        yield* expectStaged(yield* readImport(operator, named), true, named);
        expect(yield* stage(site.importOrder, null)).toBe(issued);
        expect((yield* readImport(operator, issued)).status).toBe(409);
        const signed = yield* snapshot;
        yield* site.loadSnapshot(unsignedImport(signed.storage, named));
        yield* inspectOnly(true);
      }),
    ),
  30_000,
);
