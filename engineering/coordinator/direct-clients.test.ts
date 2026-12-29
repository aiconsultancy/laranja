import { expect, test } from "bun:test";

import { Clock, Effect, Schema } from "effect";
import { customFetch } from "jose";

import { verifier } from "../../src/hosts/access.ts";
import { EnvironmentView } from "../../src/hosts/environment-contract.ts";
import { PhasePage } from "../../src/hosts/environment-events.ts";
import { gateway } from "../../src/hosts/gateway.ts";
import { prepareProjectCommand } from "../../src/hosts/project-cli.ts";
import { Report } from "./authority.ts";
import { Target } from "./delivery.ts";
import { DirectExecution } from "./direct-execution.ts";
import { destination, scope } from "./direct-folder-fixture.ts";
import { fixture, json, rehearsal } from "./direct-test-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";

const app = destination.origin;
const assertion = "Cf-Access-Jwt-Assertion";
const execute = Schema.encodeEffect(Schema.fromJsonString(DirectExecution));
const strict = { onExcessProperty: "error" } as const;
const unavailable = () =>
  Promise.reject(new Error("unexpected storage access"));
const rpc = (name: string, args: unknown = {}) => ({
  id: 1,
  jsonrpc: "2.0",
  method: "tools/call",
  params: { name, arguments: args },
});
const payload = Schema.decodeUnknownEffect(
  Schema.Struct({
    result: Schema.Struct({ structuredContent: Schema.Unknown }),
  }),
);

// Isolated service binding for this one synthetic installation. Preserve
// the signed caller. Translate only the gateway's empty environment read.
function directNamespace(host: CoordinatorRuntime) {
  const calls: string[] = [];
  return {
    calls,
    getByName: (name: string) => ({
      fetch: (request: Request) =>
        Effect.runPromise(
          Effect.gen(function* () {
            const token = request.headers.get(assertion);
            if (
              name !== scope ||
              request.url !== "https://coordinator.invalid/_environment" ||
              request.method !== "POST" ||
              request.headers.has("X-Laranja-Epoch") ||
              request.headers.get("content-type") !== "application/json" ||
              !token
            )
              return new Response(null, { status: 403 });
            const data = new Uint8Array(
              yield* Effect.promise(() => request.arrayBuffer()),
            );
            if (data.length !== 2 || data[0] !== 123 || data[1] !== 125)
              return new Response(null, { status: 409 });
            calls.push(name);
            return yield* host.request(
              scope,
              new Request(app + "/_direct-view", {
                method: "POST",
                body: "{}",
                headers: {
                  [assertion]: token,
                  "Content-Type": "application/json",
                  "Content-Length": "2",
                  "X-Laranja-Command": "1",
                },
              }),
            );
          }),
        ),
    }),
  };
}

test(
  "the signed direct journal reaches the dashboard, CLI operation and MCP after restart",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const { registration, owner, reviewer, send, reserve, approve, target } =
        yield* fixture(runtime, keys);
      expect(registration.binding.origin).toBe(app);
      const namespace = directNamespace(runtime);
      const worker = gateway(
        verifier({
          [customFetch]: () => Promise.resolve(new Response(keys.jwks)),
        }),
      );
      const env = {
        ACCESS_POLICY: yield* json(registration.rules.policy),
        ENVIRONMENT_SCOPE: scope,
        ENVIRONMENTS: namespace,
        STORE: { get: unavailable, head: unavailable, put: unavailable },
      };
      const call = Effect.fnUntraced(function* (
        token: string,
        path: string,
        command?: unknown,
      ) {
        const headers = new Headers({ [assertion]: token });
        const body = command === undefined ? undefined : yield* json(command);
        if (body) {
          headers.set("Content-Type", "application/json");
          headers.set(
            "Content-Length",
            String(new TextEncoder().encode(body).length),
          );
          headers.set("X-Laranja-Command", "1");
        }
        const request = new Request(
          app + path,
          body ? { method: "POST", headers, body } : { headers },
        );
        return yield* Effect.promise(() => worker.fetch(request, env));
      });
      const result = Effect.fnUntraced(function* (
        path: string,
        command: unknown,
      ) {
        const response = yield* call(owner, path, command);
        expect(response.status).toBe(200);
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        return yield* Effect.promise<unknown>(() => response.json());
      });
      const get = yield* prepareProjectCommand([
        "environment",
        "get",
        "--json",
      ]);
      const query = { name: get.operation.name, arguments: get.input };
      const runner = yield* keys.token("service:runner.access");
      expect((yield* send(owner, reserve)).status).toBe(200);
      expect((yield* send(reviewer, approve)).status).toBe(200);
      for (const action of ["Start", "Deliver"] as const)
        expect(
          (yield* send(
            runner,
            yield* execute({ action, target }),
            "/_direct-run",
          )).status,
        ).toBe(200);
      expect((yield* call(owner, "/p/project", query)).status).toBe(403);
      const observer = registration.rules.observer;
      const report = yield* Schema.decodeEffect(Report)({
        observer,
        observedAt: yield* Clock.currentTimeMillis,
        healthy: true,
        target: Target.make({
          ...target,
          generation: Target.fields.generation.make(1),
        }),
      });
      expect(
        (yield* send(
          yield* keys.token(observer),
          yield* Schema.encodeEffect(Schema.fromJsonString(Report))(report),
          "/_direct-observe",
        )).status,
      ).toBe(200);
      yield* runtime.restart;
      const snapshot = Effect.gen(function* () {
        const reply = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/snapshot"),
        );
        expect(reply.status).toBe(200);
        return yield* Effect.promise(() => reply.text());
      });
      const before = yield* snapshot;
      const view = yield* Schema.decodeUnknownEffect(EnvironmentView)(
        yield* result("/p/project", query),
        strict,
      );
      expect(view).toMatchObject({
        scope,
        generation: 1,
        health: "healthy",
        observedAt: report.observedAt,
        current: target.plan.release,
        actions: [],
        direct: {
          serviceId: destination.serviceId,
          tests: "Not run",
          planId: target.plan.id,
        },
      });
      expect(view.history.map((row) => row.result)).toEqual([
        "verified",
        "executing",
        "approved",
        "reserved",
      ]);
      const page = yield* call(owner, "/p/environment");
      expect(page.status).toBe(200);
      const html = yield* Effect.promise(() => page.text());
      expect(html).toContain(target.plan.release);
      expect(html).toContain("Healthy");
      expect(html).toContain(
        `<b>Direct delivery · <bdi>${destination.serviceId}</bdi></b>`,
      );
      expect(html).toContain("<span>Tests · Not run</span>");
      expect(html).toContain(
        `<dt>Direct delivery plan ID</dt><dd>${target.plan.id}</dd>`,
      );
      expect(html).not.toContain("<form");
      const tool = Effect.fnUntraced(function* (
        name: string,
        args: unknown = {},
      ) {
        const reply = yield* payload(yield* result("/p/mcp", rpc(name, args)));
        return reply.result.structuredContent;
      });
      expect(yield* tool("get_environment")).toEqual(view);
      const operation = target.operation;
      const events = Effect.fnUntraced(function* (after?: string) {
        return yield* Schema.decodeUnknownEffect(PhasePage)(
          yield* tool(
            "get_environment_events",
            after ? { operation, after } : { operation },
          ),
          strict,
        );
      });
      const first = yield* events();
      expect(first).toMatchObject({
        mode: "snapshot",
        operation,
        snapshot: view,
      });
      expect(yield* events(first.cursor)).toEqual({
        ...first,
        mode: "resumed",
        events: [],
      });
      expect(namespace.calls).toEqual(Array<string>(6).fill(scope));
      expect((yield* call(reviewer, "/p/environment")).status).toBe(403);
      expect((yield* call(reviewer, "/p/project", query)).status).toBe(403);
      expect(namespace.calls).toHaveLength(6);
      // This gateway member can read production, but lacks a current
      // coordinator grant. Possession of another reader's cursor is inert.
      const bot = yield* keys.token("service:bot.access");
      expect((yield* call(bot, "/p/project", query)).status).toBe(403);
      const denied = yield* call(
        bot,
        "/p/mcp",
        rpc("get_environment_events", { operation, after: first.cursor }),
      );
      expect(denied.status).toBe(200);
      const problem = yield* Effect.promise(() => denied.text());
      expect(problem).not.toContain(target.plan.release);
      expect(problem).not.toContain(first.cursor);
      expect(problem).not.toContain("structuredContent");
      const error = yield* Schema.decodeEffect(
        Schema.fromJsonString(
          Schema.Struct({
            jsonrpc: Schema.Literal("2.0"),
            id: Schema.Literal(1),
            error: Schema.Struct({ code: Schema.Literal(-32003) }),
          }),
        ),
      )(problem);
      expect(error.error.code).toBe(-32003);
      expect(namespace.calls).toHaveLength(8);
      const action = {
        name: "act_environment",
        arguments: {
          action: "Cancel",
          operation,
          generation: 1,
          planId: target.plan.id,
        },
      };
      expect((yield* call(owner, "/p/project", action)).status).toBe(409);
      expect(namespace.calls).toHaveLength(8);
      expect(yield* snapshot).toBe(before);

      // Make the coordinator's clock reach grant expiry even though the
      // gateway still accepts the token. Never return the prior snapshot.
      const revoke = registration.rules.expiries.find(
        (row) => row.principal === "user:owner",
      );
      if (!revoke) return yield* Effect.die("Missing grant");
      const reader = yield* keys.token("user:owner", {
        exp: Math.floor(revoke.expires / 1000) + 60,
      });
      const advance = Effect.fnUntraced(function* (at: number) {
        const response = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/late", {
            method: "POST",
            body: String(at),
          }),
        );
        expect(response.status).toBe(200);
      });
      yield* advance(revoke.expires - 1);
      const late = yield* call(reader, "/p/project", query);
      expect(late.status).toBe(200);
      expect(yield* Effect.promise(() => late.json())).toEqual({
        ...view,
        health: "unknown",
        blockers: ["The observation expired. Check the service independently."],
      });
      yield* advance(revoke.expires);
      const stopped = yield* snapshot;
      expect((yield* call(reader, "/p/environment")).status).toBe(403);
      expect((yield* call(reader, "/p/project", query)).status).toBe(403);
      const expired = yield* call(reader, "/p/mcp", rpc("get_environment"));
      expect(expired.status).toBe(200);
      expect(yield* Effect.promise(() => expired.json())).toMatchObject({
        id: 1,
        error: { code: -32003 },
      });
      expect(namespace.calls).toHaveLength(12);
      expect(yield* snapshot).toBe(stopped);
    }),
  ),
  30000,
);
