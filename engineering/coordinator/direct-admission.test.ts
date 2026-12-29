import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { destination, scope, setup } from "./direct-folder-fixture.ts";
import { DirectIntent, DirectRegistration } from "./direct-reservation.ts";
import { Environment } from "./environment.ts";
import { identities } from "./identity-fixture.ts";
import { JournalEntry } from "./journal.ts";
import { type CoordinatorRuntime, withRuntime } from "./runtime.ts";

const inspection = Schema.fromJsonString(
  Schema.Struct({
    current: DirectRegistration,
    retained: Schema.optionalKey(DirectRegistration),
    state: Environment.definition.state,
    count: Schema.Natural,
    request: Schema.optionalKey(JournalEntry),
    approval: Schema.optionalKey(JournalEntry),
    dispatch: Schema.Literal(false),
    applied: Schema.Null,
    held: Schema.Boolean,
  }),
);
const json = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const fixture = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
  keys: Effect.Success<ReturnType<typeof identities>>,
  reviewerOffset: number = 10,
  initialStatus: 201 | 409 = 201,
) {
  const expiry = Math.floor((yield* Clock.currentTimeMillis) / 1000) + 35;
  const owner = yield* keys.token("user:owner", { exp: expiry });
  const reviewer = yield* keys.token("user:check", {
    exp: expiry + reviewerOffset,
  });
  const { values, registration, run } = yield* setup({
    issuer: keys.issuer,
    token: owner,
    verify: verifier({
      [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
    }),
  });
  const bucket = yield* runtime.bucket;
  for (const [key, value] of values)
    yield* Effect.promise(() => bucket.put(key, value));
  const install = Effect.fnUntraced(function* (
    current: typeof DirectRegistration.Encoded = registration,
    beforeAdmission?: unknown,
    status: number = 200,
  ) {
    const control = yield* runtime.control;
    const staged = yield* json({ registration: current, beforeAdmission });
    yield* Effect.promise(() => control.put(scope + "/fixture", staged));
    const reply = yield* runtime.request(
      scope,
      new Request("https://fixture.invalid/install", { method: "POST" }),
    );
    expect(reply.status).toBe(status);
  });
  yield* install(registration, undefined, initialStatus);
  const inspect = Effect.gen(function* () {
    const reply = yield* runtime.request(
      scope,
      new Request("https://fixture.invalid/inspect"),
    );
    return yield* Schema.decodeEffect(inspection)(
      yield* Effect.promise(() => reply.text()),
      { onExcessProperty: "error" },
    );
  });
  const send = Effect.fnUntraced(function* (token: string, body: string) {
    return yield* runtime.request(
      scope,
      new Request(destination.origin + "/_direct", {
        method: "POST",
        headers: {
          "Cf-Access-Jwt-Assertion": token,
          "X-Laranja-Command": "1",
          "Content-Type": "application/json",
          "Content-Length": String(new TextEncoder().encode(body).length),
        },
        body,
      }),
    );
  });
  const encode = Schema.encodeEffect(Schema.fromJsonString(DirectIntent));
  const commands = Effect.fnUntraced(function* (
    current: typeof DirectRegistration.Encoded,
  ) {
    const input = yield* run(() => current);
    const { operation, generation, plan } = input;
    const target = { scope, operation, generation, plan };
    const reserve = yield* encode({ action: "Request", target });
    const approve = yield* encode({ action: "Approve", target });
    return { input, target, reserve, approve };
  });
  return {
    owner,
    reviewer,
    expiry,
    commands,
    ...(yield* commands(registration)),
    competing: run(undefined, owner, "other").pipe(
      Effect.flatMap(({ scope, operation, generation, plan }) =>
        encode({
          action: "Request",
          target: { scope, operation, generation, plan },
        }),
      ),
    ),
    registration,
    send,
    install,
    inspect,
  };
});

function rehearsal<E>(
  run: (
    runtime: CoordinatorRuntime,
    keys: Effect.Success<ReturnType<typeof identities>>,
  ) => Effect.Effect<void, E>,
) {
  return () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const keys = yield* identities();
        yield* withRuntime(
          (runtime) => run(runtime, keys),
          keys.jwks,
          undefined,
          "direct",
        );
      }),
    );
}

test(
  "signed folder decisions keep the first Access authority and exact registration across lost replies and cold restarts",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        owner,
        reviewer,
        expiry,
        reserve,
        approve,
        input,
        registration,
        send,
        inspect,
        install,
      } = yield* fixture(runtime, keys, -5);
      expect((yield* send(owner, reserve)).status).toBe(200);
      yield* runtime.restart;
      const reserved = yield* inspect;
      expect(reserved).toMatchObject({
        count: 1,
        held: false,
        state: { _tag: "reserved", live: null },
        retained: registration,
        request: {
          input,
          receipt: { result: "reserved" },
          authority: { expires: expiry * 1000, policyVersion: "v1" },
        },
      });
      const renewed = yield* keys.token("user:owner");
      expect((yield* send(renewed, reserve)).status).toBe(200);
      expect(yield* inspect).toEqual(reserved);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      yield* runtime.restart;
      const approved = yield* inspect;
      expect(approved).toMatchObject({
        count: 2,
        state: {
          _tag: "approved",
          live: null,
          requester: input.actor,
          approver: registration.reviewer,
        },
        retained: registration,
        request: reserved.request,
        approval: {
          input: { actor: registration.reviewer, plan: input.plan },
          receipt: { result: "approved" },
          authority: {
            expires: (expiry - 5) * 1000,
            policyVersion: "v1",
          },
        },
      });
      expect(
        (yield* send(yield* keys.token("user:check"), approve)).status,
      ).toBe(200);
      expect(yield* inspect).toEqual(approved);
      const delayed = yield* send(owner, reserve);
      expect(delayed.status).toBe(200);
      expect(yield* Effect.promise(() => delayed.json())).toEqual(
        reserved.request?.receipt,
      );
      expect(yield* inspect).toEqual(approved);
      yield* install(registration, {
        _tag: "Advance",
        until: (expiry - 5) * 1000,
      });
      yield* runtime.restart;
      expect(
        (yield* send(yield* keys.token("user:owner"), reserve)).status,
      ).toBe(403);
      expect(
        (yield* send(yield* keys.token("user:check"), approve)).status,
      ).toBe(403);
      expect(yield* inspect).toEqual(approved);
    }),
  ),
  30000,
);

test(
  "only signed, exact direct targets enter the fresh environment, without a dispatch or command escape",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        owner,
        reviewer,
        reserve,
        approve,
        competing,
        target,
        send,
        inspect,
      } = yield* fixture(runtime, keys);
      const initial = yield* inspect;
      for (const token of [
        "",
        reviewer,
        yield* keys.token("user:owner", { aud: "other" }),
        yield* keys.token("user:owner", {
          iss: "https://other.invalid",
        }),
      ])
        expect((yield* send(token, reserve)).status).toBe(403);
      for (const body of [
        "\ufeff" + reserve,
        reserve + " ",
        yield* json({ action: "Start", target }),
        yield* json({ action: "Request", target, allowed: true }),
      ])
        expect((yield* send(owner, body)).status).toBe(400);
      expect(
        (yield* send(
          owner,
          reserve.replace(target.plan.release, "a".repeat(64)),
        )).status,
      ).toBe(403);
      expect(
        (yield* runtime.request(
          scope,
          new Request(destination.origin + "/_environment", {
            method: "POST",
            body: reserve,
          }),
        )).status,
      ).toBe(404);
      const stale = yield* json({
        action: "Request",
        target: { ...target, generation: 1 },
      });
      expect((yield* send(owner, stale)).status).toBe(403);
      expect(yield* inspect).toEqual(initial);
      const bucket = yield* runtime.bucket;
      yield* Effect.promise(() => bucket.put("release", "existing pilot"));
      expect((yield* send(owner, reserve)).status).toBe(409);
      expect(yield* inspect).toEqual(initial);
      yield* Effect.promise(() => bucket.delete("release"));
      expect((yield* send(owner, reserve)).status).toBe(200);
      const reserved = yield* inspect;
      expect((yield* send(owner, yield* competing)).status).toBe(409);
      expect(yield* inspect).toEqual(reserved);
      expect((yield* send(owner, approve)).status).toBe(403);
      expect(
        (yield* send(reviewer, approve.replace(target.operation, "other")))
          .status,
      ).toBe(403);
      const listed = yield* Effect.promise(() =>
        bucket.list({ prefix: "direct/" }),
      );
      expect(listed.objects).toHaveLength(1);
      const [asset] = listed.objects;
      if (!asset) return yield* Effect.die("Missing archive");
      yield* Effect.promise(() => bucket.put(asset.key, "changed"));
      expect((yield* send(reviewer, approve)).status).toBe(403);
      expect(yield* inspect).toEqual(reserved);
    }),
  ),
  30000,
);

test(
  "refuse same-version replacement and recheck original Access expiry and holds before admission",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        owner,
        reviewer,
        reserve,
        approve,
        input,
        expiry,
        registration,
        send,
        inspect,
        install,
      } = yield* fixture(runtime, keys);
      const { binding, rules } = registration;
      const revoked = {
        ...registration,
        rules: { ...rules, revoked: [input.actor] },
      };
      const changed = {
        ...registration,
        binding: { ...binding, revision: 2 },
      };
      const updated = {
        ...registration,
        rules: { ...rules, observer: "service:other.access" },
      };
      for (const replacement of [revoked, changed, updated]) {
        yield* install(replacement, undefined, 409);
        yield* install(registration, {
          _tag: "Replace",
          registration: replacement,
        });
        expect((yield* send(owner, reserve)).status).toBe(409);
        expect(yield* inspect).toMatchObject({
          count: 0,
          current: registration,
          state: { _tag: "idle" },
        });
      }
      yield* install(registration, {
        _tag: "Advance",
        until: expiry * 1000,
      });
      expect((yield* send(owner, reserve)).status).toBe(403);
      expect((yield* inspect).count).toBe(0);
      yield* install();
      expect((yield* send(owner, reserve)).status).toBe(200);
      const reserved = yield* inspect;
      for (const replacement of [
        revoked,
        changed,
        updated,
        {
          ...registration,
          rules: { ...rules, revoked: [registration.reviewer] },
        },
      ]) {
        yield* install(registration, {
          _tag: "Replace",
          registration: replacement,
        });
        expect((yield* send(reviewer, approve)).status).toBe(409);
        expect(yield* inspect).toEqual(reserved);
      }
      yield* install(registration, {
        _tag: "Advance",
        until: expiry * 1000,
      });
      expect((yield* send(reviewer, approve)).status).toBe(403);
      expect(
        (yield* send(yield* keys.token("user:owner"), reserve)).status,
      ).toBe(403);
      expect(yield* inspect).toEqual(reserved);
      yield* install(registration, { _tag: "Hold" });
      expect((yield* send(reviewer, approve)).status).toBe(409);
      expect(yield* inspect).toEqual({ ...reserved, held: true });
      yield* runtime.restart;
      for (const [actor, body] of [
        [owner, reserve],
        [reviewer, approve],
      ] as const)
        expect((yield* send(actor, body)).status).toBe(409);
      expect(yield* inspect).toEqual({ ...reserved, held: true });
    }),
  ),
  30000,
);

test(
  "fresh policy versions bind the signed target and prevent a restored registration reviving approval",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        registration,
        commands,
        install,
        inspect,
        send,
        owner,
        reviewer,
        reserve,
      } = yield* fixture(runtime, keys);
      const updated = {
        ...registration,
        policyVersion: "v2",
        rules: { ...registration.rules, observer: "service:other.access" },
      };
      // A replacement commits between preparation and the decision.
      yield* install(registration, { _tag: "Replace", registration: updated });
      expect((yield* send(owner, reserve)).status).toBe(403);
      yield* runtime.restart;
      const changed = yield* inspect;
      expect(changed).toMatchObject({ current: updated, count: 0 });
      yield* install(registration, undefined, 409);
      const next = yield* commands(updated);
      yield* install(updated, { _tag: "Replace", registration });
      expect((yield* send(owner, next.reserve)).status).toBe(409);
      expect(yield* inspect).toEqual(changed);

      yield* install(updated);
      expect((yield* send(owner, reserve)).status).toBe(403);
      expect((yield* send(owner, next.reserve)).status).toBe(200);
      const reserved = yield* inspect;
      const revoked = {
        ...updated,
        policyVersion: "v3",
        rules: { ...updated.rules, revoked: [updated.reviewer] },
      };
      yield* install(updated, { _tag: "Replace", registration: revoked });
      expect((yield* send(reviewer, next.approve)).status).toBe(403);
      yield* runtime.restart;
      yield* install(updated, undefined, 409);
      expect((yield* inspect).current).toMatchObject(revoked);
      const restored = { ...updated, policyVersion: "v4" };
      yield* install(restored);
      const fresh = yield* commands(restored);
      expect(fresh.target.plan).not.toEqual(next.target.plan);
      for (const body of [next.approve, fresh.approve])
        expect((yield* send(reviewer, body)).status).toBe(403);
      expect((yield* send(owner, next.reserve)).status).toBe(403);
      expect((yield* send(owner, fresh.reserve)).status).toBe(409);
      expect(yield* inspect).toEqual({
        ...reserved,
        current: yield* Schema.decodeEffect(DirectRegistration)(restored),
      });
    }),
  ),
  30000,
);

test(
  "the first signed decisions require exact journal slots and the original empty pointer",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        owner,
        reviewer,
        reserve,
        approve,
        registration,
        send,
        inspect,
        install,
      } = yield* fixture(runtime, keys);
      const refuse = Effect.fnUntraced(function* (
        actor: string,
        command: string,
        slots: readonly string[],
        status: 403 | 409 = 409,
      ) {
        const before = yield* inspect;
        for (const key of slots) {
          yield* install(registration, { _tag: "Damage", key });
          const response = yield* send(actor, command);
          expect(response.status).toBe(status);
          expect(yield* Effect.promise(() => response.text())).toBe("");
          expect(yield* inspect).toEqual(before);
        }
        yield* install();
      });
      yield* refuse(owner, reserve, [
        "state",
        "order:2",
        "admit:other",
        "Approve:other",
        "original",
        "appliedAt",
        "pending",
        "applied",
        "refresh:other",
        "handover:receipt:1",
      ]);
      expect((yield* send(owner, reserve)).status).toBe(200);
      yield* refuse(reviewer, approve, [
        "order:9",
        "Start:other",
        "Observe:other",
        "count",
        "direct:reservation",
      ]);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      yield* refuse(owner, reserve, [
        "order:9",
        "Cancel:other",
        "recovery:reconcile:other",
      ]);
      yield* refuse(owner, reserve, ["Approve:ship"], 403);
      yield* refuse(reviewer, approve, ["admit:other", "order:2"]);
      expect((yield* send(owner, reserve)).status).toBe(200);
    }),
  ),
  30000,
);

test(
  "first installation preserves orphaned coordinator records across restart",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const inspect = Effect.gen(function* () {
        const response = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/inspect"),
        );
        return yield* Effect.promise<unknown>(() => response.json());
      });
      const fault = yield* runtime.request(
        scope,
        new Request("https://fixture.invalid/orphans", { method: "POST" }),
      );
      expect(fault.status).toBe(200);
      const prior = { count: 3, dispatch: true, applied: "prior", held: false };
      expect(yield* inspect).toEqual(prior);
      const { install } = yield* fixture(runtime, keys, 10, 409);
      yield* runtime.restart;
      expect(yield* inspect).toEqual(prior);
      yield* install(undefined, undefined, 409);
      expect(yield* inspect).toEqual(prior);
    }),
  ),
  30000,
);

test(
  "concurrent signed requests leave one reservation and retain its earlier expiry after approval",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const {
        owner,
        reviewer,
        expiry,
        reserve,
        competing,
        send,
        inspect,
        install,
      } = yield* fixture(runtime, keys);
      const other = yield* competing;
      const [first, second] = yield* Effect.all(
        [send(owner, reserve), send(owner, other)],
        { concurrency: 2 },
      );
      expect([first.status, second.status].sort((a, b) => a - b)).toEqual([
        200, 409,
      ]);
      const winner = first.ok ? reserve : other;
      const codec = Schema.fromJsonString(DirectIntent);
      const { target } = yield* Schema.decodeEffect(codec)(winner);
      yield* runtime.restart;
      const saved = yield* inspect;
      expect(saved).toMatchObject({
        count: 1,
        state: {
          _tag: "reserved",
          operation: target.operation,
          plan: target.plan,
        },
        request: {
          input: target,
          receipt: { operation: target.operation, result: "reserved" },
        },
      });
      expect(saved.approval).toBeUndefined();
      const approve = yield* Schema.encodeEffect(codec)({
        action: "Approve",
        target,
      });
      expect((yield* send(reviewer, approve)).status).toBe(200);
      const approved = yield* inspect;
      yield* install(undefined, { _tag: "Advance", until: expiry * 1000 });
      expect(
        (yield* send(yield* keys.token("user:owner"), winner)).status,
      ).toBe(403);
      expect(yield* inspect).toEqual(approved);
    }),
  ),
  30000,
);

for (const missing of ["current", "retired"])
  test(
    "a missing " +
      missing +
      " policy marker freezes the surviving reservation after restart",
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const {
          registration,
          install,
          inspect,
          send,
          owner,
          reviewer,
          reserve,
          approve,
        } = yield* fixture(runtime, keys);
        expect((yield* send(owner, reserve)).status).toBe(200);
        const next = { ...registration, policyVersion: "v2" };
        if (missing === "retired") yield* install(next);
        const saved = yield* inspect;
        const loss = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/lose-" + missing, {
            method: "POST",
          }),
        );
        expect(loss.status).toBe(200);
        yield* runtime.restart;
        yield* install(registration, undefined, 409);
        yield* install(next, undefined, 409);
        yield* install(
          { ...registration, policyVersion: "v3" },
          undefined,
          409,
        );
        expect((yield* send(owner, reserve)).status).toBe(403);
        expect((yield* send(reviewer, approve)).status).toBe(403);
        expect(yield* inspect).toEqual(saved);
      }),
    ),
    30000,
  );

for (const stage of ["idle", "reserved", "approved"] as const)
  test(
    "lost independent history freezes the " + stage + " journal across restart",
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const {
          registration,
          commands,
          install,
          inspect,
          send,
          owner,
          reviewer,
        } = yield* fixture(runtime, keys);
        const next = { ...registration, policyVersion: "v2" };
        yield* install(next);
        const { reserve, approve } = yield* commands(next);
        if (stage !== "idle")
          expect((yield* send(owner, reserve)).status).toBe(200);
        if (stage === "approved")
          expect((yield* send(reviewer, approve)).status).toBe(200);
        const loss = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/lose-prior", { method: "POST" }),
        );
        expect(loss.status).toBe(200);
        const saved = yield* inspect;
        yield* runtime.restart;
        yield* install(registration, undefined, 409);
        yield* install(next, undefined, 409);
        expect((yield* send(owner, reserve)).status).toBe(403);
        expect((yield* send(reviewer, approve)).status).toBe(403);
        expect(yield* inspect).toEqual(saved);
      }),
    ),
    30000,
  );

for (const stage of ["reserved", "approved"] as const)
  test(
    "losing the " +
      stage +
      " registration preserves the remaining recovery copy",
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const {
          registration,
          install,
          inspect,
          send,
          owner,
          reviewer,
          reserve,
          approve,
        } = yield* fixture(runtime, keys);
        expect((yield* send(owner, reserve)).status).toBe(200);
        if (stage === "approved")
          expect((yield* send(reviewer, approve)).status).toBe(200);
        const loss = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/lose-reservation", {
            method: "POST",
          }),
        );
        expect(loss.status).toBe(200);
        const saved = yield* inspect;
        yield* runtime.restart;
        yield* install(
          { ...registration, policyVersion: "v2" },
          undefined,
          409,
        );
        yield* install(registration, undefined, 409);
        expect((yield* send(owner, reserve)).status).toBe(403);
        expect((yield* send(reviewer, approve)).status).toBe(403);
        expect(yield* inspect).toEqual(saved);
      }),
    ),
    30000,
  );

for (const key of [
  "applied",
  "count",
  "state",
  "original",
  "dispatch",
  "order:1",
  "order:2",
  "direct:current",
  "recovery:hold",
  "recovery:direct-hold",
  "admit:ship",
  "Approve:ship",
])
  test(
    "losing " +
      key +
      " preserves the remaining registration and markers on restart",
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const { registration, commands, install, send, owner, reviewer } =
          yield* fixture(runtime, keys);
        const next = { ...registration, policyVersion: "v2" };
        yield* install(next);
        const { reserve, approve } = yield* commands(next);
        if (key.includes(":")) {
          expect((yield* send(owner, reserve)).status).toBe(200);
          if (key.startsWith("recovery:")) {
            yield* install(next, { _tag: "Hold" });
            expect((yield* send(reviewer, approve)).status).toBe(409);
          } else expect((yield* send(reviewer, approve)).status).toBe(200);
        }
        const loss = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/drop/" + key, {
            method: "POST",
          }),
        );
        expect(loss.status).toBe(200);
        const snapshot = Effect.gen(function* () {
          const response = yield* runtime.request(
            scope,
            new Request("https://fixture.invalid/snapshot"),
          );
          expect(response.status).toBe(200);
          return yield* Effect.promise(() => response.text());
        });
        const saved = yield* snapshot;
        yield* runtime.restart;
        yield* install(
          { ...registration, policyVersion: "v3" },
          undefined,
          409,
        );
        yield* install(next, undefined, 409);
        for (const [actor, body] of [
          [owner, reserve],
          [reviewer, approve],
        ] as const)
          expect([403, 409]).toContain((yield* send(actor, body)).status);
        expect(yield* snapshot).toBe(saved);
      }),
    ),
    30000,
  );
