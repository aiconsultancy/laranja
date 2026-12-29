import { expect, test } from "bun:test";

import { Cause, Clock, Effect, Exit, Schema } from "effect";
import { TestClock } from "effect/testing";

import { initialState } from "../../src/release/index.ts";
import { authorize, owner, sign } from "../../tests/site-fixture.ts";
import { coordinator } from "./client.ts";
import { request, scope, setup } from "./direct-folder-fixture.ts";
import { directApproval } from "./direct-reservation.ts";
import { JournalEntry } from "./journal.ts";
import { withRuntime } from "./runtime.ts";

const unavailable = () => new Response(null, { status: 503 });
const rehearsal = Effect.fnUntraced(function* () {
  const { run, registration, store, values } = yield* setup();
  const input = yield* run();
  const { operation, generation, plan } = input;
  const target = { scope, operation, generation, plan };
  const signed = request(yield* Effect.promise(() => sign("check")));
  const host = { scope, verify: authorize, current: () => registration, store };
  const snapshot = {
    ...target,
    _tag: "reserved",
    staticScope: scope,
    live: null,
    requester: input.actor,
    verifier: registration.reviewer,
  };
  const record = {
    registration,
    entry: { input, receipt: { operation, generation, result: "reserved" } },
  };
  const approval = {
    ...host,
    retained: () => record,
    state: Effect.succeed(snapshot),
  };
  return { approval, target, signed, snapshot, record, values, run };
});

test(
  "approve the exact reserved folder in Workerd, lose the reply, retry after restart and cancel without dispatch",
  () =>
    Effect.runPromise(
      withRuntime((runtime) =>
        Effect.gen(function* () {
          const { approval, target, signed, record, run } = yield* rehearsal();
          const client = coordinator(runtime, scope);
          yield* client.seed(initialState);
          const input = record.entry.input;
          const { registration } = record;
          const { rules, binding, reviewer } = registration;
          const delegation = {
            operation: target.operation,
            generation: target.generation,
            plan: target.plan,
            id: "delegated",
            delegator: input.actor,
            agent: "service:bot.access",
            team: "ops",
            expires: 2_000_000_000_000,
          };
          for (const conflict of [
            {
              ...rules,
              policy: { ...rules.policy, verifiers: [reviewer, input.actor] },
            },
            { ...rules, delegations: [delegation] },
          ]) {
            const updated = {
              ...registration,
              rules: conflict,
              binding: { ...binding, policy: conflict.policy },
            };
            const current = () => updated;
            yield* denied(run(current));
            yield* denied(
              directApproval(
                {
                  ...approval,
                  current,
                  retained: () => ({ ...record, registration: updated }),
                },
                signed,
                target,
              ),
            );
          }
          expect(yield* client.state).toMatchObject({ _tag: "idle" });
          const receipt = yield* client.decide(input);
          const entry = yield* Schema.decodeUnknownEffect(JournalEntry)({
            input,
            receipt,
          });
          const host = {
            ...approval,
            state: client.state.pipe(Effect.mapError(unavailable)),
            retained: () => ({ registration: record.registration, entry }),
          };
          const approve = directApproval(host, signed, target);
          const command = yield* approve;
          expect(command).toMatchObject({
            ...target,
            actor: record.registration.reviewer,
            action: { _tag: "Approve", fresh: true },
          });
          expect((yield* client.send(command)).status).toBe(200);
          yield* runtime.restart;
          expect(yield* client.state).toMatchObject({
            _tag: "approved",
            approver: command.actor,
          });
          for (const principal of [input.actor, command.actor]) {
            const revoked = {
              ...registration,
              rules: { ...registration.rules, revoked: [principal] },
            };
            yield* denied(
              directApproval(
                { ...host, current: () => revoked },
                signed,
                target,
              ),
            );
          }
          expect(yield* client.decide(yield* approve)).toEqual({
            result: "approved",
            operation: target.operation,
            generation: target.generation,
          });
          expect(yield* client.state).toMatchObject({
            ...target,
            _tag: "approved",
            requester: input.actor,
            approver: command.actor,
            live: null,
          });
          const pendingRetry = yield* approve;
          expect(
            yield* client.decide({ ...input, action: { _tag: "Cancel" } }),
          ).toMatchObject({ result: "cancelled" });
          // A delayed retry returns its historical receipt only.
          expect(yield* client.decide(pendingRetry)).toMatchObject({
            result: "approved",
          });
          expect(yield* client.state).toMatchObject({
            _tag: "idle",
            live: null,
          });
          expect((yield* Effect.flip(approve)).status).toBe(403);
          const next = yield* run(undefined, owner, "replacement");
          expect(yield* client.decide(next)).toMatchObject({
            result: "reserved",
          });
          expect((yield* Effect.flip(approve)).status).toBe(403);
          expect(yield* client.state).toMatchObject({
            _tag: "reserved",
            operation: "replacement",
            live: null,
          });
        }),
      ),
    ),
  30000,
);

const denied = Effect.fnUntraced(function* (
  result: ReturnType<typeof directApproval>,
) {
  const response = yield* Effect.flip(result);
  expect(response.status).toBe(403);
  expect(response.body).toBeNull();
});

test("reject substituted identities, plan, retained Request, bytes and current reservation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { approval, target, signed, snapshot, record, values } =
        yield* rehearsal();
      const { entry, registration } = record;
      const { input, receipt } = entry;
      const { plan } = target;
      for (const id of ["owner", "reader", "prod", ""]) {
        const token = yield* Effect.promise(() => sign(id));
        yield* denied(directApproval(approval, request(token), target));
      }
      yield* denied(directApproval(approval, request("invalid"), target));
      for (const claims of [
        { iss: "https://other.cloudflareaccess.com" },
        { aud: ["c".repeat(64)] },
      ]) {
        const token = yield* Effect.promise(() => sign("check", claims));
        yield* denied(directApproval(approval, request(token), target));
      }
      const { headers } = signed;
      for (const wrong of [
        new Request(signed.url, { headers }),
        new Request("https://other.example.org", { method: "POST", headers }),
      ])
        yield* denied(directApproval(approval, wrong, target));
      const current = () => ({
        ...registration,
        binding: { ...registration.binding, revision: 2 },
      });
      yield* denied(directApproval({ ...approval, current }, signed, target));
      for (const patch of [
        { scope: "studio/other/production" },
        { operation: "other" },
        { generation: 1 },
        { plan: { ...plan, id: "c".repeat(64) } },
        { plan: { ...plan, evidence: "a".repeat(64) } },
        { plan: { ...plan, release: "d".repeat(64) } },
      ]) {
        yield* denied(
          directApproval(approval, signed, { ...target, ...patch }),
        );
        yield* denied(
          directApproval(
            {
              ...approval,
              state: Effect.succeed({ ...snapshot, ...patch }),
            },
            signed,
            target,
          ),
        );
      }
      yield* denied(
        directApproval(approval, signed, { ...target, allowed: true }),
      );
      for (const patch of [
        { requester: "user:other" },
        { verifier: "user:reader" },
        { staticScope: "studio/other/production" },
        { live: "a".repeat(64) },
        { _tag: "idle" },
        { _tag: "approved", approver: "user:reader" },
        {
          _tag: "executing",
          approver: registration.reviewer,
          executor: "service:runner.access",
        },
        { unexpected: true },
      ])
        yield* denied(
          directApproval(
            {
              ...approval,
              state: Effect.succeed({ ...snapshot, ...patch }),
            },
            signed,
            target,
          ),
        );
      for (const patch of [
        { input: { ...input, actor: "user:other" } },
        { input: { ...input, action: { _tag: "Request", compatible: true } } },
        { input: { ...input, allowed: false } },
        { receipt: { ...receipt, result: "approved" } },
        { receipt: { ...receipt, operation: "other" } },
        { authority: { expires: 1, policyVersion: "v1" } },
      ])
        yield* denied(
          directApproval(
            {
              ...approval,
              retained: () => ({ registration, entry: { ...entry, ...patch } }),
            },
            signed,
            target,
          ),
        );
      yield* denied(
        directApproval(
          { ...approval, retained: () => undefined },
          signed,
          target,
        ),
      );
      for (const [key, body] of values) values.set(key, body + " ");
      yield* denied(directApproval(approval, signed, target));
      values.clear();
      yield* denied(directApproval(approval, signed, target));
    }),
  ));

test("require the original grants and reject role overlap", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { approval, target, signed, record } = yield* rehearsal();
      const { registration } = record;
      const { rules, reviewer, binding } = registration;
      const { policy } = rules;
      const requester = record.entry.input.actor;
      let reads = 0;
      const host = {
        ...approval,
        state: Effect.sync(() => {
          reads++;
          return undefined;
        }),
      };
      const renewed = {
        ...rules,
        expiries: rules.expiries.map((row) => ({
          ...row,
          expires: row.expires + 1,
        })),
      };
      yield* denied(
        directApproval(
          {
            ...host,
            current: () => ({ ...registration, rules: renewed }),
          },
          signed,
          target,
        ),
      );
      for (const principal of [reviewer, requester]) {
        for (const changed of [
          { ...rules, revoked: [principal] },
          { ...rules, observer: principal },
          { ...rules, policy: { ...policy, runner: principal } },
          {
            ...rules,
            policy: {
              ...policy,
              members: policy.members.filter(
                (member) => member.principal !== principal,
              ),
            },
          },
          {
            ...rules,
            policy: {
              ...policy,
              members: [
                ...policy.members,
                { principal: reviewer, team: "ops" },
              ],
            },
          },
          {
            ...rules,
            expiries: rules.expiries.map((row) =>
              row.principal === principal ? { ...row, expires: 1 } : row,
            ),
          },
        ]) {
          const updated = {
            ...registration,
            rules: changed,
            binding: { ...binding, policy: changed.policy },
          };
          // Even if retained and current records agree, enforce both grants.
          yield* denied(
            directApproval(
              {
                ...host,
                current: () => updated,
                retained: () => ({ ...record, registration: updated }),
              },
              signed,
              target,
            ),
          );
        }
      }
      expect(reads).toBe(0);
    }),
  ));

test("recheck the journal and hide a failed read after revocation", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { approval, target, signed, record, snapshot } = yield* rehearsal();
      const { registration } = record;
      for (const principal of [
        record.entry.input.actor,
        registration.reviewer,
      ]) {
        const revoked = {
          ...registration,
          rules: { ...registration.rules, revoked: [principal] },
        };
        for (const at of [1, 2]) {
          for (const result of [
            Effect.succeed(snapshot),
            Effect.fail(unavailable()),
            Effect.die("journal outage"),
          ]) {
            let reads = 0;
            const host = {
              ...approval,
              current: () => (reads >= at ? revoked : registration),
              state: Effect.suspend(() =>
                ++reads === at ? result : Effect.succeed(snapshot),
              ),
            };
            yield* denied(directApproval(host, signed, target));
            expect(reads).toBe(at);
          }
        }
      }
      for (const changed of [
        { ...snapshot, operation: "other" },
        { ...snapshot, _tag: "approved", approver: registration.reviewer },
      ]) {
        let reads = 0;
        const state = Effect.sync(() => (++reads === 1 ? snapshot : changed));
        yield* denied(directApproval({ ...approval, state }, signed, target));
        expect(reads).toBe(2);
      }
      for (const failure of [
        { state: Effect.fail(unavailable()) },
        { state: Effect.die("journal outage") },
        {
          store: {
            ...approval.store,
            get: () => Promise.reject(new Error("archive outage")),
          },
        },
      ]) {
        const offline = yield* Effect.flip(
          directApproval({ ...approval, ...failure }, signed, target),
        );
        expect(offline.status).toBe(503);
        expect(offline.body).toBeNull();
      }
      const interrupted = yield* Effect.exit(
        directApproval(
          { ...approval, state: Effect.interrupt },
          signed,
          target,
        ),
      );
      expect(
        Exit.isFailure(interrupted) &&
          Cause.hasInterruptsOnly(interrupted.cause),
      ).toBe(true);
    }),
  ));

test("withhold the decision when the signed verifier session expires during the final journal read", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { approval, target, snapshot } = yield* rehearsal();
      const now = yield* Clock.currentTimeMillis;
      const clock = yield* TestClock.make();
      yield* clock.setTime(now);
      const exp = Math.floor(now / 1000) + 30;
      const token = yield* Effect.promise(() =>
        sign("check", { exp, iat: exp - 31 }),
      );
      let reads = 0;
      const state = Effect.gen(function* () {
        if (++reads === 2) yield* clock.setTime(exp * 1000);
        return snapshot;
      });
      yield* denied(
        directApproval({ ...approval, state }, request(token), target).pipe(
          Effect.provideService(Clock.Clock, clock),
        ),
      );
      expect(reads).toBe(2);
    }).pipe(Effect.scoped),
  ));
