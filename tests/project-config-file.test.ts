import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { Effect, Schema } from "effect";

import { prepareProjectCommand } from "../src/hosts/project-cli.ts";
import {
  exportPreferences,
  planPreferences,
  readPreferences,
} from "../src/hosts/project-config-file.ts";
import {
  ConfigPlan,
  ProjectConfig,
  projectConfig,
} from "../src/hosts/project-config.ts";
import { PlanError } from "../src/preview-plan/index.ts";
import { authorize, fixture, policy, owner } from "./site-fixture.ts";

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
