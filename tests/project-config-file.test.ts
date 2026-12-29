import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { ConfigProvider, Console, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import {
  prepareProjectCommand,
  projectCommand,
} from "../src/hosts/project-cli.ts";
import {
  exportPreferences,
  PreferencesFile,
  planPreferences,
  readPreferences,
} from "../src/hosts/project-config-file.ts";
import {
  ConfigPlan,
  ConfigPlanInput,
  ProjectConfig,
  projectConfig,
} from "../src/hosts/project-config.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { authorize, fixture, policy, owner, worker } from "./site-fixture.ts";

const scope = { organizationId: "studio", projectId: "shop" };
const initial = {
  scope,
  origin: "default",
  revision: 0,
  canEdit: true,
  warningHours: 2,
  guidance: "",
};
const yaml = `version: 1
organizationId: "studio"
projectId: "shop"
expected: 0
guidance: ""
warningHours: 2`;
const failure = () => PlanError.make({ phase: "release" });

test("export the current project, review the same settings plan and confirm once with the signed gateway", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const actor = yield* authorize(
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          ...policy,
          changeScope: scope,
        }),
        new Request("https://example.com", {
          headers: { "Cf-Access-Jwt-Assertion": owner },
        }),
      );
      const config = projectConfig(env.STORE, actor);
      const get = config.get({}).pipe(Effect.mapError(failure));
      const current = yield* get;
      const before = [...values.entries()];
      const file = yield* exportPreferences(current);
      expect(file).toBe(yaml);
      const guidance = 'Check: "x", #1, é & 🚀';
      const changed = file
        .replace(
          'guidance: ""',
          "guidance: " +
            (yield* Schema.encodeEffect(Schema.fromJsonString(Schema.String))(
              guidance,
            )),
        )
        .replace("warningHours: 2", "warningHours: 0");
      const edit = yield* readPreferences(
        changed.split("\n").reverse().join("\r\n") + "\r\n",
      );
      const plan = planPreferences(edit, get, (input) =>
        config.plan(input).pipe(Effect.mapError(failure)),
      );
      const reviewed = yield* plan;
      expect(reviewed).toEqual(
        yield* config.plan({
          expected: edit.expected,
          guidance: edit.guidance,
          warningHours: edit.warningHours,
        }),
      );
      expect([...values.entries()]).toEqual(before);
      const saved = yield* config.apply(reviewed.apply);
      expect(saved.guidance).toBe(edit.guidance);
      expect(String(saved.guidance)).toBe(guidance);
      expect(yield* exportPreferences(saved)).toBe(
        changed.replace("expected: 0", "expected: 1"),
      );
      expect((yield* Effect.flip(plan)).phase).toBe("conflict");
      expect((yield* Effect.flip(config.apply(reviewed.apply))).status).toBe(
        409,
      );
    }),
  ));

test("do not send settings on wrong project, denial or stale revision and withhold a changed plan", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const edit = yield* readPreferences(yaml);
      const decode = Schema.decodeUnknownEffect(ProjectConfig);
      for (const patch of [
        { scope: { ...scope, projectId: "other" } },
        { scope: { ...scope, organizationId: "other" } },
        { revision: 1 },
        { canEdit: false },
      ]) {
        const current = yield* decode({ ...initial, ...patch });
        const denied = yield* Effect.flip(
          planPreferences(edit, Effect.succeed(current), () =>
            Effect.die("unexpected plan"),
          ),
        );
        expect(denied.phase).toBe(current.canEdit ? "conflict" : "access");
      }
      const current = yield* decode(initial);
      for (const [resolved, warningHours] of [
        [{ ...initial, scope: { ...scope, organizationId: "other" } }, 2],
        [initial, 3],
      ] as const) {
        const changed = yield* Schema.decodeUnknownEffect(ConfigPlan)({
          current: resolved,
          apply: {
            expected: 0,
            guidance: "",
            warningHours,
            digest: "c".repeat(64),
          },
        });
        expect(
          (yield* Effect.flip(
            planPreferences(edit, Effect.succeed(current), () =>
              Effect.succeed(changed),
            ),
          )).phase,
        ).toBe("conflict");
      }
    }),
  ));

test("only the six declared scalar fields are accepted in the versioned preferences file", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      for (const source of [
        "",
        yaml.replace("version: 1", "version: 2"),
        yaml.replace("version: 1", ""),
        yaml + "\nversion: 1",
        yaml + '\nsecret: "value"',
        yaml + '\n__proto__: "value"',
        yaml + "\ncanEdit: true",
        yaml + "\n---\n" + yaml,
        yaml + "\n<<: *a",
        yaml.replace('""', "!!str quoted"),
        yaml.replace('""', "*alias"),
        yaml.replace('""', '"a\\nb"'),
        yaml.replace('""', '"\\u200b"'),
        yaml.replace('""', '"' + "a".repeat(281) + '"'),
        yaml.replace('"shop"', '"a/b"'),
        yaml.replace("expected: 0", "expected: 9007199254740992"),
        ...["-1", "1.5", "00", "1e1", "169", '"1"', "2 # comment"].map((n) =>
          yaml.replace("warningHours: 2", "warningHours: " + n),
        ),
      ])
        expect((yield* Effect.flip(readPreferences(source))).phase).toBe(
          "arguments",
        );
    }),
  ));

test("plan a bounded YAML file with the shared CLI operation, never use it as an apply object", async () => {
  const root = mkdtempSync(join(tmpdir(), "laranja-settings-"));
  const file = join(root, "laranja.yaml");
  const link = join(root, "link.yaml");
  try {
    writeFileSync(file, yaml);
    symlinkSync(file, link);
    const cmd = (operation: string, path: string) =>
      prepareProjectCommand(["config", operation, path, "--json"]);
    const prepared = await Effect.runPromise(cmd("plan", file));
    expect(prepared.operation.name).toBe("plan_project_config");
    expect(prepared.input).toMatchObject({
      expected: 0,
      guidance: "",
      warningHours: 2,
    });
    expect(prepared.preferences).toMatchObject(scope);
    for (const attempt of [cmd("apply", file), cmd("plan", link)])
      expect((await attempt.pipe(Effect.flip, Effect.runPromise)).phase).toBe(
        "arguments",
      );
    for (const data of [yaml + "\n".repeat(65536), new Uint8Array([0xff])]) {
      writeFileSync(file, data);
      expect(
        (await cmd("plan", file).pipe(Effect.flip, Effect.runPromise)).phase,
      ).toBe("arguments");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI and MCP describe the signed gateway's YAML and plan before reviewing the matching scope", async () => {
  const { env, values, call } = fixture();
  const origin = "https://example.com";
  const root = mkdtempSync(join(tmpdir(), "laranja-config-cli-"));
  const file = join(root, "laranja.yaml");
  const calls: unknown[] = [];
  const output: unknown[] = [];
  const capture = new Proxy(await Effect.runPromise(Console.Console), {
    get(target, key, receiver): unknown {
      return key === "log"
        ? (...values: unknown[]) => output.push(...values)
        : Reflect.get(target, key, receiver);
    },
  });
  let editDescription = false;
  const endpoint = Object.assign(
    async (url: string | URL | Request, init?: RequestInit) => {
      const request = new Request(url, init);
      expect(request.url).toBe(origin + "/p/project");
      expect(request.method).toBe("POST");
      expect(
        request.headers.get("Cookie") === "CF_Authorization=" + owner,
      ).toBe(true);
      calls.push(await request.clone().json());
      request.headers.set("Cf-Access-Jwt-Assertion", owner);
      request.headers.set(
        "Content-Length",
        String((await request.clone().arrayBuffer()).byteLength),
      );
      const reply = await worker.fetch(request, env);
      if (!editDescription) return reply;
      const revised = (await reply.text()).replaceAll(
        "One line of plain text.",
        "Updated review guidance.",
      );
      expect(revised).toContain("Updated review guidance.");
      return new Response(revised, {
        status: reply.status,
        headers: reply.headers,
      });
    },
    { preconnect: fetch.preconnect },
  );
  const run = (...args: string[]) =>
    projectCommand(["config", ...args]).pipe(
      Effect.provideService(Console.Console, capture),
      // Effect 4.2.1 marks the HTTP transport stub unstable. Recheck on upgrade.
      // oxlint-disable-next-line effecttsgo/unstable-api-usage
      Effect.provideService(FetchHttpClient.Fetch, endpoint),
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            LARANJA_ACCESS_JWT: owner,
            LARANJA_ORIGIN: origin,
          }),
        ),
      ),
      Effect.result,
      Effect.runPromise,
    );
  try {
    env.ACCESS_POLICY = JSON.stringify({ ...policy, changeScope: scope });
    const before = [...values.entries()];
    expect((await run("schema", "--json"))._tag).toBe("Success");
    const schema = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.JsonObject),
    )(output.shift());
    const mcp = await call("/p/mcp", {
      id: 1,
      jsonrpc: "2.0",
      method: "tools/call",
      params: { name: "get_project_config_schema", arguments: {} },
    });
    const envelope = Schema.decodeUnknownSync(
      Schema.Struct({
        result: Schema.Struct({ structuredContent: Schema.JsonObject }),
      }),
    )(await mcp.json());
    expect(envelope.result.structuredContent).toEqual(schema);
    expect(schema).toMatchObject({
      version: 1,
      scope,
      revision: 0,
      origin: "default",
      canEdit: true,
      defaults: { guidance: "", warningHours: 2 },
      file: {
        properties: { version: { enum: [1] } },
        additionalProperties: false,
      },
      plan: {
        properties: {
          guidance: { type: "string", maxLength: 280 },
          warningHours: { type: "integer", minimum: 0, maximum: 168 },
        },
        additionalProperties: false,
      },
    });
    for (const [field, validator] of [
      ["file", PreferencesFile],
      ["plan", ConfigPlanInput],
    ] as const) {
      const expected = Schema.toJsonSchemaDocument(validator, {
        onExcessProperty: "error",
      });
      expect(schema[field]).toEqual(
        Schema.decodeUnknownSync(Schema.JsonObject)({
          ...expected.schema,
          $defs: expected.definitions,
        }),
      );
    }
    const { operation } = await Effect.runPromise(
      prepareProjectCommand(["config", "schema"]),
    );
    expect(operation.tool.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      openWorldHint: false,
    });
    if (operation.name !== "get_project_config_schema")
      throw new Error("Missing schema operation");
    const valid = Schema.is(operation.output);
    expect(valid(schema)).toBe(true);
    const planSchema = Schema.decodeUnknownSync(Schema.JsonObject)(
      schema["plan"],
    );
    const fields = Schema.decodeUnknownSync(Schema.JsonObject)(
      planSchema["properties"],
    );
    const guidance = Schema.decodeUnknownSync(Schema.JsonObject)(
      fields["guidance"],
    );
    const withGuidance = (update: unknown) => ({
      ...planSchema,
      properties: { ...fields, guidance: update },
    });
    expect(
      valid({
        ...schema,
        plan: withGuidance({
          ...guidance,
          title: "Guidance",
          description: "Revised",
        }),
      }),
    ).toBe(true);
    for (const change of [
      {
        plan: {
          ...planSchema,
          properties: { ...fields, description: { type: "string" } },
        },
      },
      { plan: withGuidance({ ...guidance, maxLength: 281 }) },
      { plan: withGuidance({ ...guidance, description: false }) },
      { version: 2 },
      { defaults: { guidance: "", warningHours: 3 } },
      { plan: { additionalProperties: true } },
      { file: {} },
    ])
      expect(valid({ ...schema, ...change })).toBe(false);
    editDescription = true;
    expect((await run("schema", "--json"))._tag).toBe("Success");
    expect(output.shift()).toContain("Updated review guidance.");
    editDescription = false;
    expect((await run("export"))._tag).toBe("Success");
    expect(output).toEqual([yaml]);
    writeFileSync(file, yaml.replace("warningHours: 2", "warningHours: 6"));
    expect((await run("plan", file, "--json"))._tag).toBe("Success");
    const plan = Schema.decodeUnknownSync(Schema.fromJsonString(ConfigPlan))(
      output[1],
    );
    expect(Number(plan.apply.warningHours)).toBe(6);
    env.ACCESS_POLICY = JSON.stringify({
      ...policy,
      changeScope: { ...scope, projectId: "other" },
    });
    expect(await run("plan", file)).toMatchObject({
      _tag: "Failure",
      failure: { phase: "conflict" },
    });
    const get = { name: "get_project_config", arguments: {} };
    expect(calls).toEqual([
      { name: "get_project_config_schema", arguments: {} },
      { name: "get_project_config_schema", arguments: {} },
      get,
      get,
      {
        name: "plan_project_config",
        arguments: { expected: 0, guidance: "", warningHours: 6 },
      },
      get,
    ]);
    expect(output).toHaveLength(2);
    expect([...values.entries()]).toEqual(before);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("export non-printable YAML characters as escapes and preserve literal backslashes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const guidance = "x\ufffe\uffff\\ufffe";
      const current = yield* Schema.decodeUnknownEffect(ProjectConfig)({
        ...initial,
        guidance,
      });
      const encoded = yield* exportPreferences(current);
      expect(encoded).toContain('guidance: "x\\ufffe\\uffff\\\\ufffe"');
      expect((yield* readPreferences(encoded)).guidance).toBe(current.guidance);
      for (const literal of ["\ufffe", "\uffff"]) {
        expect(
          (yield* Effect.flip(
            readPreferences(yaml.replace('""', '"' + literal + '"')),
          )).phase,
        ).toBe("arguments");
      }
    }),
  ));
