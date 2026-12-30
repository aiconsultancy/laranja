import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { type Brand, ConfigProvider, Effect, Schema } from "effect";

import {
  PipelineDeadline,
  projectRecovery,
  prepareProjectCommand,
  projectCommand,
} from "../src/hosts/project-cli.ts";
import { approval } from "./environment-client-fixture.ts";
import { comparison } from "./hosted-client-fixture.ts";

type Deadline<T extends Brand.Brand<"PipelineDeadline">> = T;
export type OperatorDeadline = Deadline<
  NonNullable<Parameters<typeof projectCommand>[1]>["pipeline"]["deadline"]
>;
test("the local Pipeline deadline is a positive monotonic timestamp in nanoseconds", () => {
  const valid = PipelineDeadline.make(1n);
  expect(Schema.encodeSync(PipelineDeadline)(valid)).toBe(1n);
  for (const invalid of [-1n, 0n, 1, "1"])
    expect(Schema.is(PipelineDeadline)(invalid)).toBe(false);
});

const edit = { expected: 0, guidance: "Check the guide", warningHours: 3 };
const apply = { ...edit, digest: "c".repeat(64) };
const report = {
  target: "a".repeat(64),
  current: "b".repeat(64),
  generation: 1,
  measuredAt: 100,
  result: { kind: "unreachable" },
};
const release = {
  changeId: comparison.proposal.changeId,
  release: "d".repeat(64),
  generation: 1,
};
const measurement = { ...release, observedAt: 100, valueBasisPoints: 5200 };
const decision = { ...measurement, reason: "Accept the observed improvement" };
const cursor = {
  scope: comparison.scope,
  changeId: comparison.proposal.changeId,
  proposalDigest: comparison.proposalDigest,
  sequence: 1,
  viewDigest: "b".repeat(64),
};
const query = {
  changeId: comparison.proposal.changeId,
  after: cursor,
  waitSeconds: 3,
};

test("CLI selects the shared project operations and preserves exact file inputs", async () => {
  const root = mkdtempSync(join(tmpdir(), "laranja-cli-"));
  const file = join(root, "input.json");
  try {
    for (const [args, name, input] of [
      [["config", "schema", "--json"], "get_project_config_schema", {}],
      [["config", "get"], "get_project_config", {}],
      [["config", "plan", file, "--json"], "plan_project_config", edit],
      [["config", "apply", file], "apply_project_config", apply],
      [["pipeline", "get", "--json"], "get_pipeline", {}],
      [["environment", "get", "--json"], "get_environment", {}],
      [["environment", "act", file], "act_environment", approval],
      [
        ["environment", "events", file, "--json"],
        "get_environment_events",
        { operation: approval.operation, after: "e".repeat(64) },
      ],
      [["events", file, "--json"], "watch_change_events", query],
      [["observation", "get", "--json"], "get_observation", {}],
      [["observation", "probe"], "get_observation", {}],
      [["observation", "report", file], "report_observation", report],
      [["outcome", "get", file, "--json"], "get_outcome", release],
      [["outcome", "record", file], "record_outcome", measurement],
      [["outcome", "accept", file], "accept_outcome", decision],
    ] as const) {
      writeFileSync(file, JSON.stringify(input));
      const command = await Effect.runPromise(prepareProjectCommand(args));
      expect(command.operation.name).toBe(name);
      expect(command.probe).toBe(args[1] === "probe");
      expect<unknown>(input).toEqual(command.input);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("CLI refuses malformed arguments, excess properties, symlinks and oversized files before connecting", async () => {
  const root = mkdtempSync(join(tmpdir(), "laranja-cli-"));
  const file = join(root, "input.json");
  const link = join(root, "link");
  try {
    symlinkSync(file, link);
    for (const [args, input] of [
      [["environment", "act", file], { ...approval, actor: "user:spoof" }],
      [["environment", "act", file], { ...approval, generation: -1 }],
      [["pipeline", "get", file], {}],
      [["environment", "get", file], {}],
      [
        ["environment", "events", file],
        { operation: approval.operation, after: "bad" },
      ],
      [["environment", "events", file], { operation: "" }],
      [["events"], query],
      [["config", "plan"], edit],
      [["config", "get", file], edit],
      [["config", "schema", file], edit],
      [["observation", "probe", file], report],
      [["config", "apply", file, "--json", "--json"], apply],
      [["config", "apply", file], edit],
      [["config", "plan", file], { ...edit, role: "Admin" }],
      [["events", file], { ...query, waitSeconds: 16 }],
      [["events", file], { ...query, after: { ...cursor, token: "other" } }],
      [["observation", "report", file], { ...report, verifier: "user:spoof" }],
      [["outcome", "get"], release],
      [["outcome", "get", file], { ...release, generation: 0 }],
      [
        ["outcome", "record", file],
        { ...measurement, valueBasisPoints: 10001 },
      ],
      [["outcome", "accept", file], { ...decision, actor: "user:spoof" }],
      [["events", link], query],
      [["events", file], " ".repeat(65537) + JSON.stringify(query)],
      [["events", file], "{"],
    ] as const) {
      writeFileSync(
        file,
        typeof input === "string" ? input : JSON.stringify(input),
      );
      const error = await projectCommand(args).pipe(
        Effect.provide(ConfigProvider.layer(ConfigProvider.fromUnknown({}))),
        Effect.flip,
        Effect.runPromise,
      );
      expect(error.phase).toBe("arguments");
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test("recovery points at the matching operation after a stale or lost reply", () => {
  for (const phase of ["conflict", "release"] as const) {
    expect(projectRecovery("config", phase)).toContain("config get");
    expect(projectRecovery("observation", phase)).toContain("observation get");
    expect(projectRecovery("outcome", phase)).toContain("outcome get");
    expect(projectRecovery("environment", phase)).toContain("environment get");
    expect(projectRecovery("events", phase)).toContain("cursor");
    expect(projectRecovery("promote", phase)).toBeUndefined();
  }
  expect(projectRecovery("pipeline", "access")).toContain(
    "in-process operator host",
  );
  expect(projectRecovery("config", "access")).toBeUndefined();
});
