import { expect, test } from "bun:test";

import { Clock, Effect, Schema, Stream } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { PhasePage, PhaseQuery } from "../../src/hosts/environment-events.ts";
import {
  EnvironmentStdio,
  serveEnvironmentStdio,
} from "../../src/hosts/environment-stdio.ts";
import { gatewayHandler } from "../../src/hosts/gateway.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { DirectExecution } from "./direct-execution.ts";
import { scope } from "./direct-folder-fixture.ts";
import { DirectRegistration } from "./direct-reservation.ts";
import {
  directNamespace,
  fixture,
  json,
  rehearsal,
} from "./direct-test-fixture.ts";
import { active } from "./permissions.ts";
import type { CoordinatorRuntime } from "./runtime.ts";

const strict = { onExcessProperty: "error" } as const;
const frame = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      jsonrpc: Schema.Literal("2.0"),
      id: Schema.Literal(2),
      result: Schema.Struct({
        content: Schema.Tuple([
          Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
        ]),
        structuredContent: PhasePage,
      }),
    }),
  ),
  strict,
);
const principal = "service:bot.access";
const protocolVersion = "2025-11-25";
const initialize = {
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion,
    capabilities: {},
    clientInfo: { name: "reader", version: "1.0.0" },
  },
};
const ready = { jsonrpc: "2.0", method: "notifications/initialized" };

// The operator owns one immutable installation. Each poll opens a
// new stdio session with the signed identity and the saved cursor.
const eventReader = Effect.fnUntraced(function* (
  runtime: CoordinatorRuntime,
  jwks: string,
  registration: typeof DirectRegistration.Type,
  token: string,
) {
  const clock = yield* Clock.Clock;
  const { rules } = registration;
  const namespace = directNamespace(runtime);
  const access = verifier(
    { [customFetch]: () => Promise.resolve(new Response(jwks)) },
    "tracked",
  );
  const handle = gatewayHandler(access, () =>
    Effect.die("unexpected source read"),
  );
  const unavailable = () =>
    Promise.reject(new Error("unexpected pilot access"));
  const policy = yield* json(rules.policy);
  const env = {
    ACCESS_POLICY: policy,
    ENVIRONMENT_SCOPE: scope,
    ENVIRONMENTS: namespace,
    STORE: { get: unavailable, head: unavailable, put: unavailable },
  };
  const url = registration.binding.origin + "/p/mcp";
  let current = rules;
  const poll = Effect.fnUntraced(function* (
    query: typeof PhaseQuery.Type,
    reader: string = token,
    withdraw = false,
  ) {
    const headers = {
      "Cf-Access-Jwt-Assertion": reader,
      "Content-Type": "application/json",
      "MCP-Protocol-Version": protocolVersion,
    };
    const actor = yield* access(policy, new Request(url, { headers }));
    const call = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name: "get_environment_events", arguments: query },
    };
    const lines = yield* Effect.forEach([initialize, ready, call], (row) =>
      json(row),
    );
    const output: string[] = [];
    yield* serveEnvironmentStdio.pipe(
      Effect.provideService(EnvironmentStdio, {
        actor,
        input: Stream.make(new TextEncoder().encode(lines.join("\n") + "\n")),
        current: () =>
          active(current, actor.principal, clock.currentTimeMillisUnsafe()),
        post: (body) =>
          handle(new Request(url, { method: "POST", headers, body }), env).pipe(
            Effect.ensuring(namespace.join),
          ),
        writable: Effect.sync(() => {
          if (withdraw && output.length === 1)
            current = { ...rules, revoked: [actor.principal] };
        }),
        write: (bytes) => {
          output.push(new TextDecoder().decode(bytes));
        },
      }),
    );
    expect(output).toHaveLength(2);
    const line = output[1];
    if (!line) return yield* Effect.die("missing event reply");
    return line;
  });
  const read = Effect.fnUntraced(function* (
    query: typeof PhaseQuery.Type,
    reader: string = token,
  ) {
    const { result } = yield* frame(yield* poll(query, reader));
    expect(result.content[0].text).toBe(yield* json(result.structuredContent));
    return result.structuredContent;
  });

  return { read, poll, namespace };
});

test.each([true, false])(
  "a signed Direct reader resumes through stdio after Workerd restart (healthy %s)",
  (healthy) =>
    rehearsal((runtime, keys) =>
      Effect.gen(function* () {
        const clock = yield* Clock.Clock;
        const {
          registration,
          owner,
          reviewer,
          send,
          reserve,
          approve,
          target,
        } = yield* fixture(runtime, keys, 10, 201, {
          principal,
          expires: clock.currentTimeMillisUnsafe() + 60_000,
        });
        const token = yield* keys.token(principal);
        const { operation } = yield* Schema.decodeEffect(PhaseQuery)({
          operation: target.operation,
        });
        const folder = yield* Schema.decodeEffect(DirectRegistration)(
          registration,
          strict,
        );
        const { read, poll, namespace } = yield* eventReader(
          runtime,
          keys.jwks,
          folder,
          token,
        );
        const journal = Effect.gen(function* () {
          const reply = yield* runtime.request(
            scope,
            new Request("https://fixture.invalid/snapshot"),
          );
          expect(reply.status).toBe(200);
          return yield* Effect.promise(() => reply.text());
        });
        expect((yield* send(owner, reserve)).status).toBe(200);
        expect((yield* send(reviewer, approve)).status).toBe(200);
        const runner = yield* keys.token("service:runner.access");
        const encode = Schema.encodeEffect(
          Schema.fromJsonString(DirectExecution),
        );
        for (const action of ["Start", "Deliver"] as const)
          expect(
            (yield* send(
              runner,
              yield* encode({ action, target }),
              "/_direct-run",
            )).status,
          ).toBe(200);

        const applied = yield* journal;
        const first = yield* read({ operation });
        expect(first).toMatchObject({
          mode: "snapshot",
          operation,
          events: [],
          snapshot: {
            scope,
            phase: "executing",
            generation: 1,
            current: target.plan.release,
            evidence: target.plan.evidence,
            direct: {
              tests: "Not run",
              serviceId: registration.binding.serviceId,
              planId: target.plan.id,
            },
            health: "unknown",
            actions: [],
          },
        });
        expect(first.snapshot.observedAt).toBeUndefined();
        const history = Schema.decodeEffect(EnvironmentView.fields.history);
        expect(first.snapshot.history).toEqual(
          yield* history([
            {
              operation,
              generation: 1,
              result: "executing",
              actor: "service:runner.access",
            },
            {
              operation,
              generation: 0,
              result: "approved",
              actor: "user:check",
            },
            {
              operation,
              generation: 0,
              result: "reserved",
              actor: "user:owner",
            },
          ]),
        );
        expect(first.snapshot.blockers).toEqual([
          "Awaiting the independent service check.",
        ]);
        expect(yield* journal).toBe(applied);

        const observer = folder.rules.observer;
        const identity = yield* keys.token(observer);
        const report = yield* Schema.decodeEffect(Report)({
          observer,
          healthy,
          observedAt: yield* Clock.currentTimeMillis,
          target: Target.make({
            ...target,
            generation: Target.fields.generation.make(1),
          }),
        });
        expect(
          (yield* send(
            identity,
            yield* Schema.encodeEffect(Schema.fromJsonString(Report))(report),
            "/_direct-observe",
          )).status,
        ).toBe(200);
        const saved = yield* journal;
        yield* runtime.restart;
        expect(yield* journal).toBe(saved);
        const query = { operation, after: first.cursor };
        const resumed = yield* read(query);
        expect(resumed.mode).toBe("resumed");
        expect(resumed.cursor).not.toBe(first.cursor);
        expect(resumed.events).toEqual(
          yield* history([
            {
              operation,
              actor: observer,
              generation: 1,
              result: healthy ? "verified" : "failed",
            },
          ]),
        );
        expect(resumed.snapshot).toMatchObject({
          ...first.snapshot,
          blockers: healthy
            ? []
            : ["The independent check failed. Investigate before recovery."],
          phase: "idle",
          observedAt: report.observedAt,
          health: healthy ? "healthy" : "unhealthy",
          actions: [],
          history: [...resumed.events, ...first.snapshot.history],
        });
        expect(yield* read(query)).toEqual(resumed);
        expect(yield* read({ operation, after: resumed.cursor })).toEqual({
          ...resumed,
          events: [],
        });
        const other = yield* read(
          yield* Schema.decodeEffect(PhaseQuery)({
            operation: "another",
            after: first.cursor,
          }),
        );
        expect(other).toMatchObject({
          operation: "another",
          mode: "snapshot",
          events: [],
          snapshot: resumed.snapshot,
        });
        expect(other.cursor).not.toBe(resumed.cursor);
        const separate = yield* read(query, owner);
        expect(separate).toEqual({
          ...resumed,
          cursor: separate.cursor,
          mode: "snapshot",
          events: [],
        });
        expect(separate.cursor).not.toBe(resumed.cursor);
        const denied =
          (yield* json({
            jsonrpc: "2.0",
            id: 2,
            error: { code: -32003, message: "Access denied" },
          })) + "\n";
        // The preview reviewer cannot subscribe. A current service reader
        // can lose access after the coordinator reply but before delivery.
        const count = namespace.responses.length;
        expect(yield* poll(query, reviewer)).toBe(denied);
        expect(namespace.responses).toHaveLength(count);
        expect(yield* poll(query, token, true)).toBe(denied);
        // Reconnecting with the same signed identity cannot renew access.
        expect(yield* poll(query)).not.toContain("structuredContent");
        expect(namespace.responses.slice(count)).toEqual([200]);
        expect(yield* journal).toBe(saved);
      }),
    )(),
  30000,
);
