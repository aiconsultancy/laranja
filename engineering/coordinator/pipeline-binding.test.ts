import { expect, test } from "bun:test";

import { Clock, Console, Effect, Scheduler, Schema } from "effect";

import { gatewayHandler } from "../../src/hosts/gateway.ts";
import {
  PipelineDeadline,
  projectCommand,
} from "../../src/hosts/project-cli.ts";
import { service } from "../../tests/managed-fixture.ts";
import { fixture as site, signingKeys } from "../../tests/site-fixture.ts";
import {
  binding,
  fixture,
  origin,
  request,
  selected,
  trackedAccess,
  url,
} from "./managed-pipeline-fixture.ts";
import { type PipelineBinding, readPipeline } from "./managed-pipeline.ts";
import { pipelineAccess } from "./pipeline-access.ts";
import { pipelineReader } from "./pipeline-reader.ts";

const choices = {
  head: selected.catalog.head,
  root: selected.catalog.root,
  test: { command: "unit", report: null },
};
const original = { destination: binding.destination, choices };
const pin = { ...binding.destination.pin, version: 2 };
const destination = { ...binding.destination, pin };
const setup = {
  ...selected,
  choices,
  registration: { ...selected.registration, pin },
};
const current = { ...binding, destination, setup };
const approved = { destination, choices };

const selections = [
  ["missing", current],
  ["prior version", { ...current, approvedChoices: original }],
  [
    "other proposal digest",
    {
      ...current,
      approvedChoices: {
        destination: {
          ...destination,
          pin: { ...pin, proposalDigest: "9".repeat(64) },
        },
        choices,
      },
    },
  ],
  [
    "changed choices",
    {
      ...current,
      approvedChoices: {
        destination,
        choices: { ...choices, healthySeconds: 60 },
      },
    },
  ],
  [
    "other origin",
    {
      ...current,
      approvedChoices: {
        destination: { ...destination, origin: "https://other.example.org" },
        choices,
      },
    },
  ],
  ["no choices", { ...binding, approvedChoices: original }],
  ["current", { ...current, approvedChoices: approved }],
] satisfies [string, typeof PipelineBinding.Encoded][];

test.each(selections)(
  "Pipeline checks the override approval before every client read (%s)",
  (mode, value) =>
    Effect.gen(function* () {
      const { db, reader, host, users } = yield* fixture;
      const installed = { ...host, current: () => value };
      const handle = gatewayHandler(
        trackedAccess,
        undefined,
        pipelineReader(db, installed),
      );
      const env = {
        ...site().env,
        ACCESS_POLICY: yield* Schema.encodeEffect(
          Schema.fromJsonString(Schema.Unknown),
        )(binding.policy),
      };
      const mcp = Effect.fnUntraced(function* (call: boolean) {
        const response = yield* handle(
          new Request(origin + "/p/mcp", {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "Cf-Access-Jwt-Assertion": reader,
            },
            body: call
              ? '{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"get_pipeline","arguments":{}}}'
              : '{"jsonrpc":"2.0","id":1,"method":"tools/list"}',
          }),
          env,
        );
        return yield* Effect.promise(() => response.text());
      });
      const direct = readPipeline(db, installed, request(reader));
      const lines: unknown[] = [];
      const cli = projectCommand(["pipeline", "get", "--json"], {
        pipeline: {
          identity: () => ({ origin, assertion: reader }),
          deadline: PipelineDeadline.make(
            (yield* Clock.monotonicTimeNanos) + 60_000_000_000n,
          ),
          post: (input) => handle(input, env),
        },
      }).pipe(
        Effect.provideService(
          Console.Console,
          new Proxy(yield* Console.Console, {
            get: (target, key, receiver): unknown =>
              key === "log"
                ? (line: unknown) => lines.push(line)
                : Reflect.get(target, key, receiver),
          }),
        ),
      );
      if (mode === "current") {
        const response = yield* direct;
        expect(yield* Effect.promise(() => response.json())).toMatchObject({
          version: 2,
          test: { status: "failed", match: "matching-inputs" },
        });
        expect(yield* mcp(false)).toContain("get_pipeline");
        expect(yield* mcp(true)).toContain("matching-inputs");
        yield* cli;
        expect(lines).toHaveLength(1);
        expect(String(lines[0])).toContain("matching-inputs");
        return;
      }
      expect(yield* mcp(false)).not.toContain("get_pipeline");
      expect(yield* mcp(true)).toContain("-32003");
      expect((yield* Effect.flip(cli)).phase).toBe("access");
      expect(lines).toHaveLength(0);
      expect((yield* Effect.flip(direct)).phase).toBe("grant");
      expect(users).toHaveLength(0);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["held", "skipped"])(
  "signed Pipeline shows a %s check without execution",
  (status) =>
    Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const { registration, installationId, serviceId, discovery, catalog } =
        selected;
      const setup = {
        registration,
        installationId,
        serviceId,
        discovery: {
          ...discovery,
          services: [{ ...service, setup: { ...service.setup, test: null } }],
        },
        catalog: {
          ...catalog,
          test: { required: status === "held", approved: [] },
        },
      };
      const response = yield* readPipeline(
        db,
        {
          ...host,
          current: () => ({ ...binding, setup }),
          reader: (who) => ({
            ...host.reader(who),
            authorizedHistory: (_, key) => key === null,
          }),
        },
        request(reader),
      );
      expect(yield* Effect.promise(() => response.json())).toMatchObject({
        test: { status },
      });
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each(["error", "oversize"])(
  "key transport cancels a rejected %s body before returning",
  (mode) =>
    Effect.gen(function* () {
      const { reader } = yield* fixture;
      const execute = Effect.runPromiseWith(yield* Effect.context<never>());
      let pulls = 0;
      let closed = false;
      const access = pipelineAccess(() =>
        Promise.resolve(
          new Response(
            new ReadableStream<Uint8Array>(
              {
                pull(controller) {
                  if (++pulls > 2) return controller.close();
                  controller.enqueue(new Uint8Array(32 * 1024 + 1));
                },
                cancel() {
                  return execute(
                    Effect.sync(() => {
                      closed = true;
                    }).pipe(Effect.delay("5 millis")),
                  );
                },
              },
              { highWaterMark: 0 },
            ),
            { status: mode === "error" ? 503 : 200 },
          ),
        ),
      );
      const policy = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(binding.policy);
      expect((yield* Effect.flip(access(policy, request(reader)))).status).toBe(
        403,
      );
      expect(pulls).toBe(mode === "error" ? 0 : 2);
      expect(closed).toBe(true);
    }).pipe(Effect.scoped, Effect.runPromise),
);

test.each([
  ["discovery", { discovery: { ...selected.discovery, base: "f".repeat(40) } }],
  ["catalog", { catalog: { ...selected.catalog, head: "f".repeat(40) } }],
  ["execution", { execution: { ...selected.execution, command: "other" } }],
])("a mismatched %s blocks signed direct history", (_, patch) =>
  Effect.gen(function* () {
    const { db, reader, host, users } = yield* fixture;
    const installed = {
      ...host,
      current: () => ({ ...binding, setup: { ...selected, ...patch } }),
    };
    expect(
      (yield* Effect.flip(readPipeline(db, installed, request(reader)))).phase,
    ).toBe("grant");
    expect(users).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise),
);

test("withdrawal of the override approval during history access blocks delivery", () =>
  Effect.gen(function* () {
    const { db, reader, host } = yield* fixture;
    let valid = true;
    const installed: typeof host = {
      ...host,
      current: () =>
        valid ? { ...current, approvedChoices: approved } : current,
      reader(who) {
        const source = host.reader(who);
        return {
          ...source,
          confirmedHistory(...args) {
            valid = false;
            return source.confirmedHistory(...args);
          },
        };
      },
    };
    expect(
      (yield* Effect.flip(readPipeline(db, installed, request(reader)))).phase,
    ).toBe("grant");
    expect(valid).toBe(false);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a valid key set at the byte limit still verifies", () =>
  Effect.gen(function* () {
    const { reader } = yield* fixture;
    const policy = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy);
    const json = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(signingKeys);
    const access = pipelineAccess(() =>
      Promise.resolve(new Response(json.padEnd(64 * 1024))),
    );
    expect((yield* access(policy, request(reader))).allowed("read")).toBe(true);
  }).pipe(Effect.scoped, Effect.runPromise));

test("a replacement selection must not start nested key retrieval", () =>
  Effect.gen(function* () {
    const { db, reader, host, users } = yield* fixture;
    const policy = yield* Schema.encodeEffect(
      Schema.fromJsonString(Schema.Unknown),
    )(binding.policy);
    const input = new Request(origin + "/p/project", {
      method: "POST",
      headers: request(reader).headers,
    });
    const actor = yield* trackedAccess(policy, input);
    let samples = 0;
    let loads = 0;
    const selectedReader = pipelineReader(db, {
      ...host,
      current: () =>
        ++samples < 4 ? binding : { ...current, approvedChoices: approved },
      verify: pipelineAccess(() => {
        loads++;
        return Promise.resolve(Response.json(signingKeys));
      }),
    })(
      actor,
      input,
      () => policy,
      yield* Clock.Clock,
      () => true,
    );
    if (!selectedReader) return yield* Effect.die("Missing selection");
    expect((yield* Effect.flip(selectedReader.read)).status).toBe(403);
    expect(samples).toBeGreaterThanOrEqual(4);
    expect(loads).toBe(0);
    expect(users).toHaveLength(0);
  }).pipe(Effect.scoped, Effect.runPromise));

test.each(["/pipeline", "/pipeline/view"])(
  "assertion replacement during cleanup withholds %s",
  (path) =>
    Effect.gen(function* () {
      const { db, reader, host, users } = yield* fixture;
      const input = request(reader, origin + path);
      const signal = input.signal;
      const remove = signal.removeEventListener.bind(signal);
      signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort")
          input.headers.delete("Cf-Access-Jwt-Assertion");
      };
      expect((yield* Effect.flip(readPipeline(db, host, input))).phase).toBe(
        "grant",
      );
      expect(users).toHaveLength(1);
      expect(input.headers.has("Cf-Access-Jwt-Assertion")).toBe(false);
    }).pipe(Effect.scoped, Effect.runPromise),
);

for (const address of [url, url + "/view"]) {
  test.each(["source", "first probe", "second probe"] as const)(
    "withdrawal during %s prevents the next private read at " + address,
    (point) => {
      const controller = new AbortController();
      return Effect.gen(function* () {
        const { db, reader, host } = yield* fixture;
        const input = request(reader, address);
        const run = Effect.runPromiseExitWith(yield* Effect.context<never>());
        let opened = false;
        let sources = 0;
        let queries = 0;
        let live = true;
        const prepare = db.prepare.bind(db);
        db.prepare = (sql) => {
          if (sql.startsWith("SELECT entry")) queries++;
          if (
            sql === "PRAGMA fullfsync" &&
            point !== "source" &&
            queries === (point === "first probe" ? 0 : 1)
          )
            live = false;
          return prepare(sql);
        };
        const read = readPipeline(
          db,
          {
            ...host,
            canDiscloseHistory(...args) {
              if (opened && point === "source") controller.abort();
              return live && host.canDiscloseHistory(...args);
            },
            reader(who) {
              opened = true;
              const source = host.reader(who);
              return {
                ...source,
                read(input) {
                  sources++;
                  return source.read(input);
                },
              };
            },
          },
          input,
        );
        const exit = yield* Effect.promise(() =>
          run(read, { signal: controller.signal }),
        );
        expect(input.signal.aborted).toBe(false);
        if (point === "source") {
          expect(controller.signal.aborted).toBe(true);
          expect(sources).toBe(0);
        } else expect(live).toBe(false);
        expect(queries).toBe(point === "second probe" ? 1 : 0);
        expect(exit._tag).toBe("Failure");
      }).pipe(Effect.scoped, Effect.runPromise);
    },
  );
}

test.each(["lookup", "delivery"])(
  "cancellation at the %s grant prevents further eligibility checks",
  (phase) => {
    const controller = new AbortController();
    return Effect.gen(function* () {
      const { db, reader, host } = yield* fixture;
      const input = request(reader);
      const run = Effect.runPromiseExitWith(yield* Effect.context<never>());
      let selected = false;
      let grants = 0;
      let afterCancel = 0;
      const prepare = db.prepare.bind(db);
      db.prepare = (sql) => {
        if (sql.startsWith("SELECT entry")) selected = true;
        return prepare(sql);
      };
      const remove = input.signal.removeEventListener.bind(input.signal);
      let cleanup = false;
      input.signal.removeEventListener = (
        ...args: Parameters<AbortSignal["removeEventListener"]>
      ) => {
        remove(...args);
        if (args[0] === "abort") cleanup = true;
      };
      const read = readPipeline(
        db,
        {
          ...host,
          canDiscloseHistory(...args) {
            if (phase === "delivery" ? cleanup : selected && ++grants === 3)
              controller.abort();
            return host.canDiscloseHistory(...args);
          },
          reader(who) {
            const source = host.reader(who);
            return {
              ...source,
              eligible(...args) {
                if (controller.signal.aborted) afterCancel++;
                return source.eligible(...args);
              },
            };
          },
        },
        input,
      );
      const exit = yield* Effect.promise(() =>
        run(read, { signal: controller.signal }),
      );
      expect(input.signal.aborted).toBe(false);
      expect(controller.signal.aborted).toBe(true);
      expect(afterCancel).toBe(0);
      expect(exit._tag).toBe("Failure");
    }).pipe(Effect.scoped, Effect.runPromise);
  },
);

test.each([url, url + "/view"])(
  "failed second lookup keeps eligibility inside the permission sample at %s",
  (address) =>
    Effect.gen(function* () {
      const { db, host, reader } = yield* fixture;
      const prepare = db.prepare.bind(db);
      let queries = 0;
      let failed = false;
      let grants = 0;
      let withdrawn = false;
      let unauthorized = 0;
      db.prepare = (sql) => {
        if (sql.startsWith("SELECT entry") && ++queries === 2) {
          failed = true;
          throw new Error("no readback");
        }
        return prepare(sql);
      };
      const scheduler = new Scheduler.MixedScheduler();
      scheduler.shouldYield = () => {
        if (grants < 2 || withdrawn) return false;
        withdrawn = true;
        return true;
      };
      const result = yield* Effect.flip(
        readPipeline(
          db,
          {
            ...host,
            canDiscloseHistory: (...args) =>
              !withdrawn && host.canDiscloseHistory(...args),
            reader(who) {
              const source = host.reader(who);
              return {
                ...source,
                authorizedHistory(...args) {
                  if (failed) grants++;
                  return source.authorizedHistory(...args);
                },
                eligible(...args) {
                  if (withdrawn) unauthorized++;
                  return source.eligible(...args);
                },
              };
            },
          },
          request(reader, address),
        ),
      ).pipe(Effect.provideService(Scheduler.Scheduler, scheduler));
      expect(result.phase).toBe("grant");
      expect(failed).toBe(true);
      expect(withdrawn).toBe(true);
      expect(unauthorized).toBe(0);
    }).pipe(Effect.scoped, Effect.runPromise),
);
