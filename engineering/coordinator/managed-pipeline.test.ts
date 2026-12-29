import { expect, test } from "bun:test";

import {
  Clock,
  Deferred,
  Fiber,
  Effect,
  Schema,
  ConfigProvider,
  Console,
} from "effect";
import { FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";
import { customFetch } from "jose";

import { gateway, gatewayHandler } from "../../src/hosts/gateway.ts";
import {
  ManagedTestHistory,
  ManagedRetry,
  retryManagedTest,
  finishManagedTest,
  reserveManagedTest,
} from "../../src/hosts/managed-runs.ts";
import { projectCommand } from "../../src/hosts/project-cli.ts";
import { PlanError } from "../../src/preview-plan/index.ts";
import { common, pin, primary } from "../../tests/inputs-fixture.ts";
import { execution, setup, trees } from "../../tests/managed-fixture.ts";
import { database, open } from "../../tests/managed-run-fixture.ts";
import {
  fixture as site,
  policy,
  sign,
  trackedKeyOptions,
} from "../../tests/site-fixture.ts";
import { PipelineBinding, readPipeline } from "./managed-pipeline.ts";
import { pipelineAccess } from "./pipeline-access.ts";
import { pipelineReader } from "./pipeline-reader.ts";

const trackedAccess = pipelineAccess(trackedKeyOptions[customFetch]);
const origin = "https://preview.example.org";
const url = origin + "/pipeline";
const selected = {
  ...setup,
  catalog: {
    ...setup.catalog,
    test: { required: true, approved: [{ command: "unit", report: null }] },
  },
};
const binding = {
  destination: {
    origin,
    installationId: setup.installationId,
    serviceId: setup.serviceId,
    environment: "preview",
    pin,
  },
  policy: { ...policy, changeScope: pin.scope },
  setup: selected,
} satisfies typeof PipelineBinding.Encoded;
type Host = Parameters<typeof readPipeline>[1];
const request = (token: string, address = url) =>
  new Request(address, { headers: { "Cf-Access-Jwt-Assertion": token } });
const decode = Schema.decodeUnknownEffect(ManagedTestHistory, {
  onExcessProperty: "error",
});

const fixture = Effect.gen(function* () {
  const file = yield* database;
  const run = yield* Effect.scoped(
    Effect.gen(function* () {
      const writer = yield* open(file);
      const host = {
        current: Effect.succeed(selected),
        read: trees(),
        eligible: () => true,
      };
      const first = yield* reserveManagedTest(writer, host);
      if (first.status !== "reserved")
        return yield* Effect.die("Missing reservation");
      const { run } = first;
      yield* finishManagedTest(writer, host, {
        run,
        result: {
          key: run.key,
          head: run.pin.revision,
          result: "failed",
          durationMs: 412,
        },
      });
      return run;
    }),
  );
  const db = yield* open(file);
  db.exec("PRAGMA query_only=ON");
  const now = Math.floor((yield* Clock.currentTimeMillis) / 1000);
  const claims = { iat: now, exp: now + 60 };
  const signed = (id: string) => Effect.promise(() => sign(id, claims));
  const reader = yield* signed("reader");
  const users: string[] = [];
  const host: Host = {
    current: () => binding,
    verify: trackedAccess,
    permitted: (who, target) =>
      (who === "user:reader" || who === "service:bot.access") &&
      target.serviceId === binding.destination.serviceId &&
      target.installationId === binding.destination.installationId,
    canDiscloseHistory: (who, target) =>
      (who === "user:reader" || who === "service:bot.access") &&
      target.installationId === binding.destination.installationId &&
      target.serviceId === binding.destination.serviceId,
    reader: (who) => {
      users.push(who);
      return {
        read: trees(),
        eligible: (_, entry) =>
          entry.action === "reuse" &&
          entry.run.id === run.id &&
          entry.result.durationMs === 412 &&
          entry.result.result === "failed",
        authorizedHistory: (_, key) => key?.fingerprint === run.key.fingerprint,
        confirmedHistory: (_, _key, chain) =>
          chain.run?.id === run.id &&
          chain.previous === null &&
          chain.result?.result === "failed",
      };
    },
  };
  return { db, now, signed, reader, users, host, run };
});

test("signed preview reader and service see the same redacted failed attempt after restart", () =>
  Effect.gen(function* () {
    const { db, signed, reader, host, users, run } = yield* fixture;
    for (const token of [reader, yield* signed("")]) {
      const response = yield* readPipeline(db, host, request(token));
      expect(response.status).toBe(200);
      expect(response.headers.get("Cache-Control")).toBe("no-store");
      expect(response.headers.get("Cross-Origin-Resource-Policy")).toBe(
        "same-origin",
      );
      const history = yield* decode(
        yield* Effect.promise<unknown>(() => response.json()),
      );
      expect<unknown>(history).toEqual({
        installationId: setup.installationId,
        serviceId: setup.serviceId,
        scope: pin.scope,
        changeId: pin.changeId,
        version: pin.version,
        generation: pin.generation,
        candidateId: pin.candidateId,
        head: pin.revision,
        advisory: true,
        test: {
          runId: run.id,
          originHead: pin.revision,
          required: true,
          status: "failed",
          durationMs: 412,
          match: "same-candidate",
        },
      });
    }
    expect(users).toEqual(["user:reader", "service:bot.access"]);
  }).pipe(Effect.scoped, Effect.runPromise));

test("an invalid assertion, wrong service, crossed scope or stale candidate cannot open the history reader", () =>
  Effect.gen(function* () {
    const { db, signed, reader, host, users } = yield* fixture;
    for (const input of [
      new Request(url),
      request(reader + "x"),
      request(yield* signed("owner")),
      request(yield* signed("unknown")),
      request(reader, url + "?run=latest"),
      request(reader, "https://other.example.org/pipeline"),
      new Request(url, { method: "POST" }),
    ])
      expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
        "grant",
      );
    const { destination, policy } = binding;
    for (const patch of [
      { destination: { ...destination, pin: { ...pin, generation: 2 } } },
      { destination: { ...destination, installationId: "other" } },
      { destination: { ...destination, serviceId: "other" } },
      {
        policy: {
          ...policy,
          changeScope: { ...pin.scope, projectId: "other" },
        },
      },
      { policy: { ...policy, audience: "b".repeat(64) } },
      { policy: { ...policy, grants: [] } },
    ]) {
      const current = () => ({ ...binding, ...patch });
      expect(
        (yield* Effect.flip(
          readPipeline(db, { ...host, current }, request(reader)),
        )).phase,
      ).toBe("grant");
    }
    expect(users).toEqual([]);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each([
  "expiry",
  "rewind",
  "abort",
  "moved",
  "policy",
  "reader",
  "supervisor",
] as const)(
  "a signed history read stops before disclosing a result after %s",
  (fault) => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const { db, now, reader, host } = yield* fixture;
      const clock = yield* TestClock.make();
      yield* clock.setTime(now * 1000 + 500);
      const input = new Request(request(reader), { signal: cancel.signal });
      let current: unknown = binding;
      let active = true;
      let confirmed = false;
      const checked: Host = {
        ...host,
        current: () => current,
        permitted: (who, target) => active && host.permitted(who, target),
        reader(who) {
          const original = host.reader(who);
          return {
            ...original,
            read: (source) =>
              original
                .read(source)
                .pipe(
                  Effect.tap(() =>
                    fault === "expiry"
                      ? clock.setTime((now + 60) * 1000)
                      : fault === "rewind"
                        ? clock.setTime(now * 1000 + 499)
                        : Effect.void,
                  ),
                ),
            confirmedHistory(...args) {
              confirmed = true;
              if (fault === "reader") active = false;
              if (fault === "abort") cancel.abort();
              if (fault === "moved")
                current = {
                  ...binding,
                  setup: {
                    ...selected,
                    execution: {
                      ...selected.execution,
                      policyDigest: "7".repeat(64),
                    },
                  },
                };
              if (fault === "policy")
                current = {
                  ...binding,
                  policy: { ...binding.policy, members: [] },
                };
              return (
                original.confirmedHistory(...args) && fault !== "supervisor"
              );
            },
          };
        },
      };
      const refusal = yield* Effect.flip(
        readPipeline(db, checked, input).pipe(
          Effect.provideService(Clock.Clock, clock),
        ),
      );
      expect(refusal.phase).toBe("grant");
      expect(confirmed).toBe(fault !== "expiry" && fault !== "rewind");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test("matching history requires disclosure permission even when no run exists", () =>
  Effect.gen(function* () {
    const { db, reader, host, run } = yield* fixture;
    const empty = yield* open(yield* database);
    empty.exec("PRAGMA query_only=ON");
    const head = "f".repeat(40);
    const candidate = { ...pin, revision: head, changeId: "C-25" };
    const next = {
      ...binding,
      destination: { ...binding.destination, pin: candidate },
      setup: {
        ...selected,
        catalog: { ...selected.catalog, head },
        discovery: { ...selected.discovery, head },
        registration: {
          pin: candidate,
          contributions: [common, { ...primary, revision: head }],
        },
      },
    } satisfies typeof PipelineBinding.Encoded;
    let visible = false;
    let reads = 0;
    const restricted: Host = {
      ...host,
      current: () => next,
      canDiscloseHistory: (actor, target) =>
        visible &&
        host.canDiscloseHistory(actor, target) &&
        target.pin.revision === head,
      reader(who) {
        reads++;
        const source = host.reader(who);
        return {
          ...source,
          eligible: (setup, entry) => visible && source.eligible(setup, entry),
          confirmedHistory: (_, _key, chain) =>
            chain.run === null || chain.run.id === run.id,
        };
      },
    };
    for (const journal of [empty, db])
      expect(
        (yield* Effect.flip(readPipeline(journal, restricted, request(reader))))
          .phase,
      ).toBe("grant");
    expect(reads).toBe(0);
    visible = true;
    for (const journal of [empty, db]) {
      const result = yield* readPipeline(journal, restricted, request(reader));
      const history = yield* decode(
        yield* Effect.promise<unknown>(() => result.json()),
      );
      expect(history.test).toMatchObject(
        journal === db
          ? {
              status: "failed",
              match: "matching-inputs",
              originHead: pin.revision,
            }
          : { status: "held", reason: "unreserved" },
      );
    }
  }).pipe(Effect.scoped, Effect.runPromise));

test("an aborted Pipeline read interrupts and joins a pending source read", () => {
  const cancel = new AbortController();
  return Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    let closed = false;
    const pending: Host = {
      ...host,
      reader: (who) => ({
        ...host.reader(who),
        read: () =>
          Effect.callback<never>(() => {
            cancel.abort();
            return Effect.delay(
              Effect.sync(() => {
                closed = true;
              }),
              "10 millis",
            );
          }),
      }),
    };
    const input = new Request(request(reader), { signal: cancel.signal });
    const error = yield* Effect.flip(
      readPipeline(db, pending, input).pipe(Effect.timeout("2 seconds")),
    );
    expect(error).toMatchObject({ phase: "grant" });
    expect(closed).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise);
});

test.each([
  "result",
  "store",
  "defect",
  "interruption",
  "construction",
  "selected error",
  "HTML attempt",
  "JSON attempt",
  "HTML origin",
  "JSON origin",
] as const)(
  "revoking one grant at the final handoff withholds the %s",
  (mode) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const input = request(
        reader,
        mode.startsWith("HTML") ? url + "/view" : url,
      );
      const specific =
        mode.endsWith("attempt") ||
        mode.endsWith("origin") ||
        mode === "selected error";
      let disclose = true;
      let entered = false;
      const signal = input.signal;
      const remove = signal.removeEventListener.bind(signal);
      // Listener cleanup runs as the abort race joins, after the lookup.
      signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") disclose = false;
      };
      const changed: Host = {
        ...host,
        canDiscloseHistory: (who, destination) =>
          (specific || disclose) && host.canDiscloseHistory(who, destination),
        reader(who) {
          if (mode === "construction") {
            entered = true;
            throw new Error("private");
          }
          const source = host.reader(who);
          return {
            ...source,
            confirmedHistory(...args) {
              if (mode === "selected error") throw new Error("private");
              return source.confirmedHistory(...args);
            },
            eligible: (setup, entry) =>
              (disclose ||
                (!mode.endsWith("attempt") && mode !== "selected error")) &&
              source.eligible(setup, entry),
            authorizedHistory: (setup, key) =>
              (disclose || !mode.endsWith("origin")) &&
              source.authorizedHistory(setup, key),
            read(input) {
              entered = true;
              if (mode === "interruption") return Effect.interrupt;
              if (mode === "defect") throw new Error("private");
              if (mode === "store")
                return Effect.fail(PlanError.make({ phase: "store" }));
              return source.read(input);
            },
          };
        },
      };
      const error = yield* Effect.flip(readPipeline(db, changed, input));
      expect(entered).toBe(true);
      expect(disclose).toBe(false);
      expect(error.phase).toBe("grant");
    }).pipe(Effect.scoped, Effect.runPromise),
);

test("a reader interruption with continuing authority withholds the result as unavailable", () =>
  Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    const halted: Host = {
      ...host,
      reader: (who) => ({ ...host.reader(who), read: () => Effect.interrupt }),
    };
    expect(
      (yield* Effect.flip(readPipeline(db, halted, request(reader)))).phase,
    ).toBe("store");
  }).pipe(Effect.scoped, Effect.runPromise));
test("the private Pipeline page shows the signed result only while both grants hold", () =>
  Effect.gen(function* () {
    const { db, reader, host, run } = yield* fixture;
    const view = url + "/view";
    const page = yield* readPipeline(db, host, request(reader, view));
    expect(page.headers.get("Content-Type")).toContain("text/html");
    expect(page.headers.get("Content-Security-Policy")).toContain(
      "frame-ancestors 'none'",
    );
    expect(page.headers.get("Cache-Control")).toBe("no-store");
    expect(page.headers.get("Cross-Origin-Resource-Policy")).toBe(
      "same-origin",
    );
    const html = yield* Effect.promise(() => page.text());
    for (const word of [
      "Failed",
      "412 ms",
      "Same candidate",
      pin.revision,
      run.id,
      pin.changeId,
    ])
      expect(html).toContain(word);
    for (const word of [
      "<script",
      "<form",
      "user:reader",
      reader,
      "registry.example.org",
      run.key.fingerprint,
      "Healthy",
    ])
      expect(html).not.toContain(word);
    for (const input of [
      new Request(view),
      request(reader, view + "?candidate=other"),
      request(reader + "x", view),
    ])
      expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
        "grant",
      );
    for (const gate of ["permitted", "canDiscloseHistory"] as const) {
      let allowed = true;
      const revoked: Host = {
        ...host,
        [gate]: () => allowed,
        reader(who) {
          const source = host.reader(who);
          return {
            ...source,
            confirmedHistory(...args) {
              allowed = false;
              return source.confirmedHistory(...args);
            },
          };
        },
      };
      expect(
        (yield* Effect.flip(readPipeline(db, revoked, request(reader, view))))
          .phase,
      ).toBe("grant");
      expect(allowed).toBe(false);
    }
    const empty = yield* open(yield* database);
    empty.exec("PRAGMA query_only=ON");
    expect(
      (yield* Effect.flip(readPipeline(empty, host, request(reader, view))))
        .phase,
    ).toBe("grant");
  }).pipe(Effect.scoped, Effect.runPromise));

test("the earlier timeout needs an independent disclosure grant through delivery", () =>
  Effect.gen(function* () {
    const { host, reader } = yield* fixture;
    const db = yield* open(yield* database);
    const writer = {
      current: Effect.succeed(selected),
      read: trees(),
      eligible: () => true,
    };
    const first = yield* reserveManagedTest(db, writer);
    if (first.status !== "reserved")
      return yield* Effect.die("Missing first job");
    const timeout = yield* Schema.decodeEffect(ManagedRetry)({
      run: first.run,
      execution,
      operator: "user:private",
      reason: "timeout",
      worker: "stopped",
      durationMs: 30000,
      digest: "d".repeat(64),
    });
    const verifiedTimeout = (_: unknown, receipt: typeof ManagedRetry.Type) =>
      Schema.toEquivalence(ManagedRetry)(timeout, receipt);
    const { run } = yield* retryManagedTest(
      db,
      { ...writer, authorizedRetry: () => true, verifiedTimeout },
      timeout,
    );
    db.exec("PRAGMA query_only=ON");
    let visible = false;
    const selectedHost: Host = {
      ...host,
      reader(who) {
        const source = host.reader(who);
        return {
          ...source,
          verifiedTimeout,
          eligible: (_, entry) =>
            entry.action === "wait" && entry.run.id === run.id,
          canDiscloseTimeout: (_: unknown, receipt: typeof ManagedRetry.Type) =>
            visible && receipt.run.id === first.run.id,
          confirmedHistory: (_setup, _key, history) =>
            history.previous?.id === first.run.id && history.run?.id === run.id,
        };
      },
    };
    for (const address of [url, url + "/view"]) {
      const read = () =>
        readPipeline(db, selectedHost, request(reader, address));
      visible = false;
      expect((yield* Effect.flip(read())).phase).toBe("grant");
      visible = true;
      for (const missing of ["permission", "proof", "invalid"] as const) {
        const denied: Host = {
          ...selectedHost,
          reader(who) {
            const { canDiscloseTimeout, verifiedTimeout, ...source } =
              selectedHost.reader(who);
            if (!verifiedTimeout || !canDiscloseTimeout)
              throw new Error("Missing retry controls");
            if (missing === "permission") return { ...source, verifiedTimeout };
            if (missing === "proof") return { ...source, canDiscloseTimeout };
            return {
              ...source,
              canDiscloseTimeout,
              verifiedTimeout: () => false,
            };
          },
        };
        expect(
          (yield* Effect.flip(
            readPipeline(db, denied, request(reader, address)),
          )).phase,
        ).toBe("grant");
      }
      const response = yield* read();
      const text = yield* Effect.promise(() => response.text());
      expect(text).toContain(first.run.id);
      expect(text).toContain(run.id);
      expect(text).not.toContain("user:private");
      const input = request(reader, address);
      const signal = input.signal;
      const remove = signal.removeEventListener.bind(signal);
      signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") visible = false;
      };
      expect(
        (yield* Effect.flip(readPipeline(db, selectedHost, input))).phase,
      ).toBe("grant");
      expect(visible).toBe(false);
    }
  }).pipe(Effect.scoped, Effect.runPromise));
test("the signed project CLI and MCP share one selected Pipeline result and lose access together", () =>
  Effect.gen(function* () {
    const { db, reader, signed, host, run } = yield* fixture;
    const env = {
      ...site().env,
      ACCESS_POLICY: yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy),
    };
    let allowed = true;
    let eligible = true;
    const selected = pipelineReader(db, {
      ...host,
      reader(who) {
        const source = host.reader(who);
        return {
          ...source,
          eligible: (setup, entry) => eligible && source.eligible(setup, entry),
        };
      },
      canDiscloseHistory: (who, destination) =>
        allowed && host.canDiscloseHistory(who, destination),
    });
    const app = gateway(trackedAccess, undefined, selected);
    const post = Effect.fnUntraced(function* (
      token: string,
      payload: unknown,
      worker: ReturnType<typeof gateway> = app,
    ) {
      const body = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(payload);
      const input = new Request(origin + "/p/mcp", {
        method: "POST",
        body,
        headers: {
          "Content-Type": "application/json",
          "Content-Length": String(Buffer.byteLength(body)),
          "Cf-Access-Jwt-Assertion": token,
        },
      });
      const reply = yield* Effect.promise<Response>(() =>
        worker.fetch(input, env),
      );
      expect(reply.headers.get("Cache-Control")).toContain("no-store");
      if (reply.status === 403) {
        expect(yield* Effect.promise(() => reply.text())).toBe("");
        return reply.status;
      }
      return yield* Effect.promise<unknown>(() => reply.json());
    });
    const name = "get_pipeline";
    const list = { jsonrpc: "2.0", id: 1, method: "tools/list" };
    const rpc = {
      jsonrpc: "2.0",
      id: 2,
      method: "tools/call",
      params: { name, arguments: {} },
    };
    const tools = Effect.fnUntraced(function* (
      worker: ReturnType<typeof gateway> = app,
    ) {
      const reply = yield* Schema.decodeUnknownEffect(
        Schema.Struct({
          result: Schema.Struct({
            tools: Schema.Array(Schema.Struct({ name: Schema.String })),
          }),
        }),
      )(yield* post(reader, list, worker));
      return reply.result.tools.map((tool) => tool.name);
    });
    expect(yield* tools()).toContain(name);
    expect(yield* tools(gateway(trackedAccess))).not.toContain(name);
    let transport = app;
    const endpoint = Object.assign(
      (url: unknown, init?: RequestInit) => {
        const request = new Request(String(url), init);
        expect(request.url).toBe(origin + "/p/project");
        expect(request.headers.get("Cookie")).toBe(
          "CF_Authorization=" + reader,
        );
        request.headers.set("Cf-Access-Jwt-Assertion", reader);
        return request
          .clone()
          .arrayBuffer()
          .then((bytes) => {
            request.headers.set("Content-Length", String(bytes.byteLength));
            return transport.fetch(request, env);
          });
      },
      { preconnect: fetch.preconnect },
    );
    const logger = yield* Console.Console;
    const lines: unknown[] = [];
    const cli = projectCommand(["pipeline", "get", "--json"]).pipe(
      Effect.provideService(
        Console.Console,
        new Proxy(logger, {
          get(target, key, receiver): unknown {
            if (key === "log")
              return (...args: unknown[]) => lines.push(...args);
            return Reflect.get(target, key, receiver);
          },
        }),
      ),
      // Pinned Effect HTTP test transport, as in selected.test.ts.
      // oxlint-disable-next-line effecttsgo/unstable-api-usage
      Effect.provideService(FetchHttpClient.Fetch, endpoint),
      Effect.provideService(
        ConfigProvider.ConfigProvider,
        ConfigProvider.fromUnknown({
          LARANJA_ACCESS_JWT: reader,
          LARANJA_ORIGIN: origin,
        }),
      ),
    );
    yield* cli;
    const raw = yield* Schema.decodeUnknownEffect(Schema.String)(lines[0]);
    const history = yield* Schema.decodeEffect(
      Schema.fromJsonString(ManagedTestHistory),
    )(raw, { onExcessProperty: "error" });
    expect(history.test).toMatchObject({
      status: "failed",
      durationMs: 412,
      runId: run.id,
    });
    expect(yield* post(yield* signed(""), rpc)).toMatchObject({
      result: { structuredContent: history },
    });
    const direct = yield* readPipeline(db, host, request(reader));
    expect<unknown>(yield* Effect.promise(() => direct.json())).toEqual(
      history,
    );
    expect(
      yield* post(reader, {
        ...rpc,
        params: { name, arguments: { serviceId: "other" } },
      }),
    ).toMatchObject({ error: { code: -32602 } });
    expect(yield* post(yield* signed("owner"), rpc)).toMatchObject({
      error: { code: -32003 },
    });
    // Lose just this attempt after the signed result is decoded. The
    // gateway must still withhold the finished MCP envelope.
    const revoked = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      if (!access) return;
      return {
        ...access,
        read: access.read.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              eligible = false;
            }),
          ),
        ),
      };
    });
    expect(yield* post(reader, rpc, revoked)).toBe(403);
    expect(eligible).toBe(false);
    eligible = true;
    const unavailable = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      return (
        access && {
          ...access,
          read: Effect.fail(new Response("private", { status: 503 })),
        }
      );
    });
    expect(yield* post(reader, rpc, unavailable)).toBe(403);
    const defective = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      return access && { ...access, read: Effect.die("private") };
    });
    expect(yield* post(reader, rpc, defective)).toBe(403);
    let checked = false;
    transport = gateway(trackedAccess, undefined, (...args) => {
      const access = selected(...args);
      if (!access) return;
      return {
        ...access,
        current: () => {
          if (!eligible) checked = true;
          return access.current();
        },
        read: access.read.pipe(
          Effect.flatMap(() => {
            eligible = false;
            return Effect.fail(new Response("private", { status: 503 }));
          }),
        ),
      };
    });
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(eligible).toBe(false);
    expect(checked).toBe(true);
    expect(lines).toHaveLength(1);
    eligible = true;
    transport = app;
    const other = gateway(
      trackedAccess,
      undefined,
      pipelineReader(db, {
        ...host,
        current: () => ({
          ...binding,
          destination: {
            ...binding.destination,
            origin: "https://other.example.org",
          },
        }),
      }),
    );
    expect(yield* tools(other)).not.toContain(name);
    expect(yield* post(reader, rpc, other)).toMatchObject({
      error: { code: -32003 },
    });
    let inspected = false;
    const unrelated = gateway(trackedAccess, undefined, () => {
      inspected = true;
      throw new Error("private");
    });
    expect(
      yield* post(
        reader,
        {
          ...rpc,
          params: { name: "get_project_config_schema", arguments: {} },
        },
        unrelated,
      ),
    ).toHaveProperty("result");
    expect(inspected).toBe(false);
    expect(yield* tools(unrelated)).not.toContain(name);
    expect(inspected).toBe(true);
    allowed = false;
    expect(yield* tools()).not.toContain(name);
    expect(yield* post(reader, rpc)).toMatchObject({ error: { code: -32003 } });
    expect((yield* Effect.flip(cli)).phase).toBe("access");
    expect(lines).toHaveLength(1);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["authorization", "project", "mcp", "unscoped"] as const)(
  "abort before dispatch joins %s cleanup",
  (phase) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, host, reader } = yield* fixture;
      const env = {
        ...site().env,
        ACCESS_POLICY: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy),
      };
      if (phase === "unscoped") env.ACCESS_POLICY = site().env.ACCESS_POLICY;
      let closed = false;
      const stalled = Effect.callback<never>(() => {
        controller.abort();
        return Effect.delay(
          Effect.sync(() => {
            closed = true;
          }),
          "10 millis",
        );
      });
      const handle = gatewayHandler(
        phase === "authorization" ? () => stalled : trackedAccess,
        undefined,
        pipelineReader(db, host),
      );
      const input = new Request(
        origin +
          "/p/" +
          (phase === "mcp" || phase === "unscoped" ? "mcp" : "project"),
        {
          method: "POST",
          signal: controller.signal,
          headers: {
            "Cf-Access-Jwt-Assertion": reader,
            "Content-Length": "1",
            "Content-Type": "application/json",
            "X-Laranja-Command": "1",
          },
          body: new ReadableStream<Uint8Array>(
            {
              pull() {
                controller.abort();
              },
              cancel() {
                closed = true;
              },
            },
            { highWaterMark: 0 },
          ),
        },
      );
      const response = yield* handle(input, env).pipe(
        Effect.timeout("1 second"),
      );
      expect(response.status).toBe(403);
      expect(closed).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

const discovery = (token: string, signal?: AbortSignal, call = false) =>
  new Request(origin + "/p/mcp", {
    method: "POST",
    body: call
      ? '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_pipeline","arguments":{}}}'
      : '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
    headers: {
      "Content-Type": "application/json",
      "Cf-Access-Jwt-Assertion": token,
    },
    ...(signal ? { signal } : {}),
  });
const localEnv = Effect.gen(function* () {
  return {
    ...site().env,
    ACCESS_POLICY: yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy),
  };
});

test.each(["discovery", "read", "nested"] as const)(
  "Pipeline %s refuses a clock rewind after signed key verification",
  (phase) =>
    Effect.gen(function* () {
      const { db, reader, host, now, users } = yield* fixture;
      const env = yield* localEnv;
      let at = now * 1000;
      let verifications = 0;
      let permits = 0;
      const access = pipelineAccess((url) => {
        verifications++;
        at += 1000;
        return trackedKeyOptions[customFetch](url);
      });
      const check: typeof access = (...args) =>
        access(...args).pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              if (phase === "discovery") at -= 500;
            }),
          ),
        );
      const source = yield* Clock.Clock;
      const clock: Clock.Clock = {
        currentTimeNanos: source.currentTimeNanos,
        currentTimeNanosUnsafe: () => source.currentTimeNanosUnsafe(),
        monotonicTimeNanos: source.monotonicTimeNanos,
        monotonicTimeNanosUnsafe: () => source.monotonicTimeNanosUnsafe(),
        currentTimeMillis: Effect.sync(() => at),
        currentTimeMillisUnsafe: () => at,
        sleep: (duration: Parameters<typeof source.sleep>[0]) =>
          source.sleep(duration),
      };
      const handle = gatewayHandler(check, undefined, (...args) => {
        const selected = pipelineReader(db, {
          ...host,
          verify: access,
          permitted(...params) {
            if (phase === "nested" && verifications === 2 && ++permits === 1)
              at += 1000;
            return host.permitted(...params);
          },
          canDiscloseHistory(...params) {
            if (phase === "nested" && permits === 2) at -= 500;
            return host.canDiscloseHistory(...params);
          },
        })(...args);
        if (!selected) return;
        return {
          ...selected,
          read: Effect.suspend(() => {
            if (phase === "read") at -= 500;
            return selected.read;
          }),
        };
      });
      const response = yield* handle(
        discovery(reader, undefined, phase !== "discovery"),
        env,
      ).pipe(Effect.provideService(Clock.Clock, clock));
      const text = yield* Effect.promise(() => response.text());
      expect(users).toHaveLength(0);
      if (phase === "discovery") {
        expect(response.status).toBe(200);
        expect(text).toContain("list_previews");
        expect(text).not.toContain("get_pipeline");
      } else expect(response.status).toBe(403);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["request", "interrupt", "nested"] as const)(
  "Pipeline key lookup drains independently on %s cancellation",
  (mode) => {
    const cancel = new AbortController();
    return Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const env = yield* localEnv;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      let closed = false;
      let calls = 0;
      const started = yield* Deferred.make<void>();
      const access = pipelineAccess((url, { signal }) => {
        if (++calls !== (mode === "nested" ? 2 : 1))
          return trackedKeyOptions[customFetch](url);
        return execute(
          Effect.gen(function* () {
            yield* Deferred.succeed(started, undefined);
            return yield* Effect.never;
          }).pipe(
            Effect.ensuring(
              Effect.delay(
                Effect.sync(() => {
                  closed = true;
                }),
                "10 millis",
              ),
            ),
          ),
          { signal },
        );
      });
      const handle = gatewayHandler(
        access,
        undefined,
        pipelineReader(db, { ...host, verify: access }),
      );
      const first = yield* Effect.forkChild(
        handle(discovery(reader, cancel.signal, mode === "nested"), env),
      );
      yield* Deferred.await(started);
      const second = yield* Effect.forkChild(handle(discovery(reader), env));
      yield* Effect.yieldNow;
      if (mode === "request") {
        cancel.abort();
        expect((yield* Fiber.join(first)).status).toBe(403);
      } else {
        yield* Fiber.interrupt(first);
        expect(cancel.signal.aborted).toBe(false);
      }
      expect(closed).toBe(true);
      const reply = yield* Fiber.join(second);
      expect(yield* Effect.promise(() => reply.text())).toContain(
        "get_pipeline",
      );
    }).pipe(Effect.timeout("2 seconds"), Effect.scoped, Effect.runPromise);
  },
);
