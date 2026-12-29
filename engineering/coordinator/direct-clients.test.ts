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
import { manifestKey } from "./desired.ts";
import { DirectExecution } from "./direct-execution.ts";
import { destination, scope } from "./direct-folder-fixture.ts";
import { fixture, json, rehearsal } from "./direct-test-fixture.ts";
import type { CoordinatorRuntime } from "./runtime.ts";

const app = destination.origin;
const assertion = "Cf-Access-Jwt-Assertion";
const execute = Schema.encodeEffect(Schema.fromJsonString(DirectExecution));
const strict = { onExcessProperty: "error" } as const;
const accessDenied = {
  jsonrpc: "2.0",
  id: 1,
  error: { code: -32003, message: "Access denied" },
};
const rpc = (name: string, args: unknown = {}) => ({
  id: 1,
  jsonrpc: "2.0",
  method: "tools/call",
  params: { name, arguments: args },
});
const payload = Schema.decodeUnknownEffect(
  Schema.Struct({
    jsonrpc: Schema.Literal("2.0"),
    id: Schema.Literal(1),
    result: Schema.Struct({
      content: Schema.Tuple([
        Schema.Struct({ type: Schema.Literal("text"), text: Schema.String }),
      ]),
      structuredContent: Schema.Unknown,
    }),
  }),
);

// Isolated service binding for this one synthetic installation. Preserve
// the signed caller. Translate only the gateway's empty environment read.
function directNamespace(host: CoordinatorRuntime) {
  const calls: string[] = [];
  const lookups: string[] = [];
  const responses: number[] = [];
  return {
    calls,
    lookups,
    responses,
    getByName: (name: string) => {
      lookups.push(name);
      return {
        fetch: (request: Request) =>
          Effect.runPromise(
            Effect.gen(function* () {
              calls.push(name);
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
              const response = yield* host.request(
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
              responses.push(response.status);
              return response;
            }),
          ),
      };
    },
  };
}

test(
  "the signed direct journal reaches the dashboard, CLI operation and MCP after restart",
  rehearsal((runtime, keys) =>
    Effect.gen(function* () {
      const { registration, owner, reviewer, send, reserve, approve, target } =
        yield* fixture(runtime, keys, 10, 201, {
          principal: "user:prod",
          expires: (yield* Clock.currentTimeMillis) + 120000,
        });
      let fallback = false;
      const unavailable = () => {
        fallback = true;
        return Promise.reject(new Error("unexpected storage access"));
      };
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
        const response = yield* Effect.promise(() =>
          worker.fetch(request, env),
        );
        expect(response.headers.get("Cache-Control")).toContain("no-store");
        if (!response.ok) {
          const text = yield* Effect.promise(() => response.clone().text());
          if (path === "/p/environment") {
            expect(text).not.toContain(target.plan.release.slice(0, 12));
            expect(text).not.toContain(target.plan.id);
          } else expect(text).toBe("");
        }
        return response;
      });
      const result = Effect.fnUntraced(function* (
        path: string,
        command: unknown,
        token: string = owner,
      ) {
        const response = yield* call(token, path, command);
        expect(response.status).toBe(200);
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
      const snapshot = Effect.gen(function* () {
        const reply = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/snapshot"),
        );
        expect(reply.status).toBe(200);
        return yield* Effect.promise(() => reply.text());
      });
      const before = yield* snapshot;
      yield* runtime.restart;
      expect(yield* snapshot).toBe(before);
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
        token: string = owner,
      ) {
        const reply = yield* payload(
          yield* result("/p/mcp", rpc(name, args), token),
          strict,
        );
        expect(reply.result.content[0].text).toBe(
          yield* json(reply.result.structuredContent),
        );
        return reply.result.structuredContent;
      });
      expect(yield* tool("get_environment")).toEqual(view);
      const operation = target.operation;
      const events = Effect.fnUntraced(function* (
        after?: string,
        token: string = owner,
      ) {
        return yield* Schema.decodeUnknownEffect(PhasePage)(
          yield* tool(
            "get_environment_events",
            after ? { operation, after } : { operation },
            token,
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
      expect(namespace.lookups).toEqual(namespace.calls);
      expect(namespace.responses).toEqual([403, 200, 200, 200, 200, 200]);
      // This gateway member can read production, but lacks a current
      // coordinator grant. Another reader's cursor cannot bypass that denial.
      const bot = yield* keys.token("service:bot.access");
      expect((yield* call(bot, "/p/project", query)).status).toBe(403);
      const denied = yield* call(
        bot,
        "/p/mcp",
        rpc("get_environment_events", { operation, after: first.cursor }),
      );
      expect(denied.status).toBe(200);
      expect(yield* Effect.promise(() => denied.json())).toEqual(accessDenied);
      expect(namespace.calls).toHaveLength(8);
      expect(namespace.responses.slice(-2)).toEqual([403, 403]);
      // This adapter explicitly refuses any write before forwarding.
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
      expect(namespace.calls).toHaveLength(9);
      expect(namespace.responses).toHaveLength(8);
      expect(yield* snapshot).toBe(before);

      const other = yield* keys.token("user:prod");
      const separate = yield* events(first.cursor, other);
      expect(separate.cursor).not.toBe(first.cursor);
      expect(separate).toEqual({
        ...first,
        cursor: separate.cursor,
        mode: "snapshot",
        events: [],
      });
      expect(yield* events(separate.cursor, other)).toEqual({
        ...separate,
        mode: "resumed",
        events: [],
      });
      // Make the coordinator's clock reach grant expiry even though the
      // gateway still accepts the token. Never return the prior snapshot.
      const grant = registration.rules.expiries.find(
        (row) => row.principal === "user:owner",
      );
      if (!grant) return yield* Effect.die("Missing grant");
      const reader = yield* keys.token("user:owner", {
        exp: Math.floor(grant.expires / 1000) + 60,
      });
      const advance = Effect.fnUntraced(function* (
        at: number,
        when: "late" | "late-return" = "late",
      ) {
        const response = yield* runtime.request(
          scope,
          new Request("https://fixture.invalid/" + when, {
            method: "POST",
            body: String(at),
          }),
        );
        expect(response.status).toBe(200);
      });
      expect(yield* snapshot).toBe(before);
      yield* advance(grant.expires - 1);
      const stale = yield* snapshot;
      const late = yield* call(reader, "/p/project", query);
      expect(late.status).toBe(200);
      const unknown = {
        ...view,
        health: "unknown",
        blockers: ["The observation expired. Check the service independently."],
      };
      expect(yield* Effect.promise(() => late.json())).toEqual(unknown);
      expect(yield* tool("get_environment", {}, reader)).toEqual(unknown);
      const dashboard = yield* call(reader, "/p/environment");
      expect(dashboard.status).toBe(200);
      expect(yield* Effect.promise(() => dashboard.text())).toContain(
        "Health unknown",
      );
      expect(yield* snapshot).toBe(stale);
      // Admit with 1 ms remaining and expire only when delivering the
      // prepared response. Keep admission fixed for the proof faults too.
      yield* advance(grant.expires, "late-return");
      const stopped = yield* snapshot;
      expect((yield* call(reader, "/p/environment")).status).toBe(403);
      expect((yield* call(reader, "/p/project", query)).status).toBe(403);
      const expired = yield* call(reader, "/p/mcp", rpc("get_environment"));
      expect(expired.status).toBe(200);
      expect(yield* Effect.promise(() => expired.json())).toEqual(accessDenied);
      expect(namespace.calls).toHaveLength(17);
      expect(namespace.responses.slice(-3)).toEqual([403, 403, 403]);
      expect(yield* snapshot).toBe(stopped);

      // The other reader still has a current grant. Lose only the settled
      // manifest and demonstrate that no client falls back to the old view.
      expect((yield* call(other, "/p/project", query)).status).toBe(200);
      const bucket = yield* runtime.bucket;
      const key = manifestKey(report.target);
      const original = yield* Effect.promise(() => bucket.get(key));
      if (!original) return yield* Effect.die("Missing manifest");
      const bytes = yield* Effect.promise(() => original.text());
      const changed = yield* Schema.encodeEffect(Schema.fromJsonString(Target))(
        {
          ...report.target,
          operation: Target.fields.operation.make("swap"),
        },
      );
      expect(report.target.operation).toBe(
        Target.fields.operation.make("ship"),
      );
      expect(bytes.replace('"operation":"ship"', '"operation":"swap"')).toBe(
        changed,
      );
      expect(changed.length).toBe(bytes.length);
      yield* Effect.promise(() => bucket.put(key, changed));
      const altered = yield* Effect.promise(() => bucket.get(key));
      if (!altered) return yield* Effect.die("Missing altered manifest");
      expect(
        new Uint8Array(yield* Effect.promise(() => altered.arrayBuffer())),
      ).toEqual(new TextEncoder().encode(changed));
      expect((yield* call(other, "/p/project", query)).status).toBe(503);
      yield* Effect.promise(() => bucket.put(key, bytes));
      expect((yield* call(other, "/p/project", query)).status).toBe(200);
      yield* Effect.promise(() => bucket.delete(key));
      expect(yield* Effect.promise(() => bucket.head(key))).toBeNull();
      for (const response of [
        yield* call(other, "/p/project", query),
        yield* call(other, "/p/environment"),
      ])
        expect(response.status).toBe(503);
      const lost = yield* call(
        other,
        "/p/mcp",
        rpc("get_environment_events", { operation, after: separate.cursor }),
      );
      expect(lost.status).toBe(200);
      expect(yield* Effect.promise(() => lost.json())).toEqual({
        jsonrpc: "2.0",
        id: 1,
        error: {
          code: -32603,
          message:
            "Project operation unavailable. Recheck state before retrying.",
        },
      });
      expect(yield* snapshot).toBe(stopped);
      // Even the missing-manifest error is private at the return boundary.
      expect((yield* call(reader, "/p/project", query)).status).toBe(403);
      expect(yield* snapshot).toBe(stopped);
      expect(namespace.calls).toEqual(Array<string>(24).fill(scope));
      expect(namespace.lookups).toEqual(namespace.calls);
      expect(namespace.responses).toHaveLength(23);
      expect(namespace.responses.slice(-7)).toEqual([
        200, 503, 200, 503, 503, 503, 403,
      ]);
      expect(fallback).toBe(false);
    }),
  ),
  30000,
);
