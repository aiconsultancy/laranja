import { expect, test } from "bun:test";

import { type Brand, Clock, Effect, Schema } from "effect";

import {
  readPilotRelease,
  servingState,
} from "../../src/hosts/production-release.ts";
import { encodeFence, Generation } from "../../src/release/index.ts";
import { Target } from "./delivery.ts";
import {
  approvalKey,
  HandoverApproval,
  currentApproval,
} from "./handover-approval.ts";
import { ApprovalReceipt, OrderDigest } from "./handover-order.ts";
import { identities } from "./identity-fixture.ts";
import { Rules } from "./permissions.ts";
import { expectStaged, pilot } from "./pilot-fixture.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";
import {
  access,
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
];

const requester = "user:requester";
const backup = "user:backup";
const parties = { requester, approver };
const pause = { _tag: "Pause", scope, epoch: 1 };
const activate = { _tag: "Activate", scope, epoch: 2 };
const restore = { _tag: "Restore", scope, epoch: 3 };

// Adds a separate requester and a second eligible approver.
const staff = (rules: typeof Rules.Encoded, expires: number) => ({
  ...rules,
  policy: {
    ...rules.policy,
    verifiers: [approver, backup],
    members: [
      ...rules.policy.members,
      { principal: requester, team: "ops" },
      { principal: backup, team: "build" },
    ],
  },
  expiries: [
    ...rules.expiries,
    { principal: requester, expires },
    { principal: backup, expires },
  ],
});

type Keys = Effect.Success<ReturnType<typeof identities>>;

const setUp = Effect.fnUntraced(function* (
  host: CoordinatorRuntime,
  keys: Keys,
) {
  const { configure, put, rules } = yield* access(
    host,
    keys,
    Generation.make(17),
  );
  const site = yield* pilot(host, keys, scope);
  const staffed = staff(rules, (yield* Clock.currentTimeMillis) + 600_000);
  yield* configure(staffed);
  const { first, earlier, approve, submit } = site;
  const stage = (
    instruction: unknown,
    approval: object | null = parties,
    target = earlier,
  ) => site.stageOrder(instruction, target, { approval });
  const importOrder = {
    _tag: "Import",
    scope,
    original: first,
    expected: first,
  };
  const run = Effect.fnUntraced(function* (
    instruction: unknown,
    receipt: object,
    approval: typeof parties = parties,
  ) {
    const pin = yield* stage(instruction, approval);
    expect((yield* approve(pin, approval.approver)).status).toBe(200);
    const response = yield* submit(operator, pin);
    expect(response.status).toBe(200);
    expect(yield* Effect.promise<unknown>(() => response.json())).toEqual(
      receipt,
    );
    return pin;
  });
  const expectRefused = Effect.fnUntraced(function* (
    pin: string,
    callers: readonly string[] = [],
  ) {
    const before = yield* snapshot;
    for (const who of callers)
      expect((yield* approve(pin, who)).status).toBe(403);
    expect((yield* submit(operator, pin)).status).toBe(403);
    expect(yield* snapshot).toEqual(before);
  });
  const imported = { epoch: 1, writer: "pilot", pointer: first };
  // Everything a refused command must leave alone: R2, provider and SQLite.
  const snapshot = Effect.gen(function* () {
    const response = yield* host.request(
      scope,
      new Request("https://coordinator.test/"),
    );
    const storage = yield* Schema.decodeUnknownEffect(
      Schema.Record(Schema.String, Schema.Unknown),
    )(yield* Effect.promise<unknown>(() => response.json()));
    return { ...(yield* site.records), storage };
  });
  return {
    ...site,
    snapshot,
    expectRefused,
    configure,
    put,
    staffed,
    stage,
    run,
    importOrder,
    imported,
    importPilot: run(importOrder, imported),
    paused: { epoch: 2, writer: "paused", pointer: first },
  };
});

type Snapshot = Effect.Success<
  Effect.Success<ReturnType<typeof setUp>>["snapshot"]
>;
const withoutApprovals = ({ storage, ...shared }: Snapshot) => ({
  ...shared,
  storage: Object.fromEntries(
    Object.entries(storage).filter(
      ([key]) => !key.startsWith("handover:approval:"),
    ),
  ),
});

const execution = ({ storage }: Snapshot, pin: string) =>
  storage["handover:execution:" + pin];
const reopening = ({ storage }: Snapshot) => storage["handover:reopening"];
const attempts = ({ storage }: Snapshot) =>
  storage["handover:reopening-attempts"];
const decodeRecord = Schema.decodeUnknownEffect(HandoverApproval);

// Another order for the same step, with the backup approver.
const covered = { requester, approver: backup };
const restorePaused = { ...restore, epoch: 2 };

const drill = <E>(
  use: (
    site: Effect.Success<ReturnType<typeof setUp>>,
    host: CoordinatorRuntime,
    keys: Keys,
  ) => Effect.Effect<void, E>,
) =>
  Effect.runPromise(
    Effect.gen(function* () {
      const keys = yield* identities();
      yield* withRuntime(
        (host) =>
          setUp(host, keys).pipe(
            Effect.flatMap((site) => use(site, host, keys)),
          ),
        keys.jwks,
        scope,
        "approval",
      );
    }),
  );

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

test(
  "a step without a separate, eligible human approver changes nothing",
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
            rules: { policy: { ...policy, verifiers: [agent] } },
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
        expect((yield* approve(pin)).status).toBe(200);
        expect((yield* submit(operator, pin)).status).toBe(200);
        yield* expectStaged(yield* readImport(operator, pin), true);
        const renewed = yield* decodeRecord(execution(yield* snapshot, pin));
        expect(renewed.approvedAt).toBeGreaterThan(used.approvedAt);
      }),
    ),
  30_000,
);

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
  site: Effect.Success<ReturnType<typeof setUp>>,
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
  site: Effect.Success<ReturnType<typeof setUp>>,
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
          yield* expectStaged(yield* readImport(operator, issued), staged);
          expect((yield* approve(issued)).status).toBe(403);
          expect((yield* submit(operator, issued)).status).toBe(403);
          yield* expectStaged(yield* readImport(operator, issued), staged);
          expect(yield* snapshot).toEqual(before);
        });
        yield* inspectOnly(false);
        const named = yield* stage(site.importOrder);
        expect(named).not.toBe(issued);
        yield* expectStaged(yield* readImport(operator, named), false);
        yield* site.importPilot;
        yield* expectStaged(yield* readImport(operator, named), true);
        expect(yield* stage(site.importOrder, null)).toBe(issued);
        yield* inspectOnly(true);
      }),
    ),
  30_000,
);
