import { expect, test } from "bun:test";

import { type Brand, Effect, Option, Schema } from "effect";

import { SettingsProps } from "../src/hosts/dashboard-settings.ts";
import { settingsPage } from "../src/hosts/dashboard.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import {
  ConfigApplyInput,
  ConfigPlan,
  ConfigPlanInput,
  ConfigQuery,
  ProjectConfig,
  previewWarnings,
  projectConfig,
} from "../src/hosts/project-config.ts";
import { comparison } from "./hosted-client-fixture.ts";
import { authorize, fixture, owner, policy, sign } from "./site-fixture.ts";

export type RevisionContract<
  T extends Brand.Brand<"ProjectConfigRevision"> =
    typeof ProjectConfig.Type.revision,
> = T;
export type DigestContract<
  T extends Brand.Brand<"ConfigPlanDigest"> =
    typeof ConfigApplyInput.Type.digest,
> = T;
export type GuidanceContract<
  T extends Brand.Brand<"ReviewGuidance"> = typeof ProjectConfig.Type.guidance,
> = T;
export type WarningContract<
  T extends Brand.Brand<"PreviewWarningHours"> =
    typeof ProjectConfig.Type.warningHours,
> = T;

const scope = { organizationId: "studio", projectId: "site" };
const scoped = { ...policy, changeScope: scope };
const actor = (token = owner, app: typeof policy = scoped) =>
  authorize(
    JSON.stringify(app),
    new Request("https://example.com", {
      headers: { "Cf-Access-Jwt-Assertion": token },
    }),
  );
const desired = ConfigPlanInput.make({
  expected: ConfigPlanInput.fields.expected.make(0),
  guidance: ConfigPlanInput.fields.guidance.make(
    "Check the mobile navigation.",
  ),
  warningHours: ConfigPlanInput.fields.warningHours.make(4),
});
const strict = { onExcessProperty: "error" } as const;

test("preview settings reject bad data and undeclared configuration keys", () => {
  expect(Schema.is(ConfigQuery)({})).toBe(true);
  expect(Schema.is(ConfigQuery)({ scope })).toBe(false);
  expect(Schema.is(ConfigQuery)([])).toBe(false);
  const decode = Schema.decodeUnknownOption(ConfigPlanInput, strict);
  const valid = (value: unknown) => Option.isSome(decode(value));
  expect(valid(desired)).toBe(true);
  for (const patch of [
    { expected: -1 },
    { expected: 0.1 },
    { expected: 2 ** 53 },
    { warningHours: -1 },
    { warningHours: 169 },
    { warningHours: 1.5 },
    { guidance: "a".repeat(281) },
    { guidance: "one\ntwo" },
    { guidance: "\u0000" },
    { guidance: "invisible\u200b" },
    { guidance: "hidden\u{e0041}" },
    { guidance: "variation\ufe0f" },
    { guidance: "\ud800" },
    { grants: [] },
  ])
    expect(valid({ ...desired, ...patch })).toBe(false);
  expect(Schema.is(ConfigApplyInput)({ ...desired, digest: "wrong" })).toBe(
    false,
  );
});

test("plan is read-only and apply binds the reviewed values, caller and current project revision", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const config = projectConfig(env.STORE, yield* actor());
      const initial = yield* config.get({});
      expect(yield* Schema.encodeEffect(ProjectConfig)(initial)).toEqual({
        scope,
        origin: "default",
        revision: 0,
        canEdit: true,
        guidance: "",
        warningHours: 2,
      });
      const plan = yield* config.plan(desired);
      expect(plan.current).toEqual(initial);
      const wire = Schema.fromJsonString(ConfigPlan);
      expect(
        yield* Schema.decodeEffect(wire)(
          yield* Schema.encodeEffect(wire)(plan),
          strict,
        ),
      ).toEqual(plan);
      expect(values.size).toBe(0);
      const { apply } = plan;
      expect(
        (yield* Effect.flip(
          config.apply({ ...apply, guidance: initial.guidance }),
        )).status,
      ).toBe(409);
      expect(
        (yield* Effect.flip(
          config.apply({ ...apply, warningHours: initial.warningHours }),
        )).status,
      ).toBe(409);
      const other = projectConfig(
        env.STORE,
        yield* actor(owner, {
          ...scoped,
          changeScope: { ...scope, projectId: "other" },
        }),
      );
      expect((yield* Effect.flip(other.apply(apply))).status).toBe(409);
      expect(values.size).toBe(0);
      const saved = yield* config.apply(apply);
      expect(yield* Schema.encodeEffect(ProjectConfig)(saved)).toEqual({
        scope,
        origin: "project",
        revision: 1,
        canEdit: true,
        guidance: desired.guidance,
        warningHours: 4,
      });
      expect(yield* config.get({})).toEqual(saved);
      expect((yield* other.get({})).revision).toBe(initial.revision);
      expect((yield* Effect.flip(config.apply(apply))).status).toBe(409);
      expect((yield* Effect.flip(config.plan(desired))).status).toBe(409);
      const reset = yield* config.plan({
        ...desired,
        expected: saved.revision,
        guidance: initial.guidance,
        warningHours: initial.warningHours,
      });
      expect((yield* config.apply(reset.apply)).revision).toBe(
        ProjectConfig.fields.revision.make(2),
      );
      expect(values.size).toBe(1);
    }),
  ));

test("current preview authority is required for every operation, even with a valid plan", async () => {
  const reader = await sign("reader");
  const second = await sign("second");
  const otherAudience = "b".repeat(64);
  const sameUser = await sign("owner", { aud: [otherAudience] });
  return Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const { apply } = yield* projectConfig(env.STORE, yield* actor()).plan(
        desired,
      );
      const viewer = projectConfig(env.STORE, yield* actor(reader));
      expect((yield* viewer.get({})).canEdit).toBe(false);
      expect((yield* Effect.flip(viewer.plan(desired))).status).toBe(403);
      const demoted = projectConfig(
        env.STORE,
        yield* actor(owner, {
          ...scoped,
          grants: scoped.grants.map((g) =>
            g.team === "ops" ? { ...g, preview: "Viewer" } : g,
          ),
        }),
      );
      expect((yield* Effect.flip(demoted.apply(apply))).status).toBe(403);
      const another = projectConfig(
        env.STORE,
        yield* actor(second, {
          ...scoped,
          members: [
            ...scoped.members,
            { principal: "user:second", team: "ops" },
          ],
        }),
      );
      expect((yield* Effect.flip(another.apply(apply))).status).toBe(409);
      const differentApp = projectConfig(
        env.STORE,
        yield* actor(sameUser, { ...scoped, audience: otherAudience }),
      );
      expect((yield* Effect.flip(differentApp.apply(apply))).status).toBe(409);
      const disabled = projectConfig(env.STORE, yield* actor(owner, policy));
      expect((yield* Effect.flip(disabled.get({}))).status).toBe(404);
      const revoked = projectConfig(
        env.STORE,
        yield* actor(owner, { ...scoped, members: [] }),
      );
      expect((yield* Effect.flip(revoked.get({}))).status).toBe(403);
      expect(values.size).toBe(0);
    }),
  );
});

test("competing writers keep one revision and unreadable state never falls back to defaults", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values } = fixture();
      const config = projectConfig(env.STORE, yield* actor());
      const { apply } = yield* config.plan(desired);
      const attempts = yield* Effect.all(
        [
          Effect.result(config.apply(apply)),
          Effect.result(config.apply(apply)),
        ],
        { concurrency: 2 },
      );
      expect(attempts.map((r) => r._tag).sort()).toEqual([
        "Failure",
        "Success",
      ]);
      for (const key of values.keys()) values.set(key, "{}");
      expect((yield* Effect.flip(config.get({}))).status).toBe(503);
      expect((yield* Effect.flip(config.apply(apply))).status).toBe(503);
    }),
  ));

test("warn only for the current project's verified previews in the configured expiry window", () => {
  const config = Schema.decodeSync(ProjectConfig)({
    scope: comparison.scope,
    origin: "project",
    revision: 1,
    guidance: "",
    warningHours: 1,
    canEdit: false,
  });
  const candidate = comparison.candidates[0];
  const expires = 4_000_000;
  const view = Schema.decodeSync(Comparison)({
    ...comparison,
    candidates: [
      {
        ...candidate,
        preview: {
          status: "verified",
          verifier: "user:check",
          ticket: {
            expires,
            artifactDigest: "f".repeat(64),
            key: "b".repeat(32),
          },
        },
      },
      {
        ...candidate,
        pin: { ...candidate.pin, candidateId: "other" },
        preview: { status: "stale" },
      },
    ],
  });
  expect(previewWarnings(config, comparison, expires - 1)).toEqual([]);
  expect(previewWarnings(config, view, expires - 3_600_001)).toEqual([]);
  expect(previewWarnings(config, view, expires - 3_600_000)).toEqual([
    candidate.pin.candidateId,
  ]);
  expect(previewWarnings(config, view, expires)).toEqual([]);
  expect(
    previewWarnings(
      { ...config, warningHours: ProjectConfig.fields.warningHours.make(0) },
      view,
      expires - 1,
    ),
  ).toEqual([]);
  expect(
    previewWarnings(
      {
        ...config,
        scope: ProjectConfig.fields.scope.make({
          ...config.scope,
          projectId:
            ProjectConfig.fields.scope.fields.projectId.make("unrelated"),
        }),
      },
      view,
      expires - 1,
    ),
  ).toEqual([]);
});

test("settings show a failed production check with its time, verifier and next step", async () => {
  const snapshot = {
    target: "a".repeat(64),
    generation: 1,
    current: "b".repeat(64),
  };
  const page = Schema.decodeSync(SettingsProps)({
    config: {
      scope,
      origin: "project",
      revision: 1,
      guidance: "<script>alert(1)</script>",
      warningHours: 0,
      canEdit: false,
    },
    observation: {
      origin: "https://site.example.org",
      ...snapshot,
      canReport: false,
      status: "unhealthy",
      incidents: [],
      reason: "http-failure",
      nextAction: "check-route",
      report: {
        ...snapshot,
        verifier: "user:check",
        measuredAt: 1_800_000_000_000,
        receivedAt: 1_800_000_000_001,
        result: { kind: "failed", status: 503 },
      },
    },
  });
  const result = await Effect.runPromise(settingsPage(page));
  expect(result.status).toBe(200);
  const html = await result.text();
  expect(html).toContain("HTTP 503");
  expect(html).toContain("user:check");
  expect(html).toContain("2027-01-15 08:00:00 UTC");
  expect(html).toContain("Check the production route");
  expect(html).toContain("&lt;script&gt;");
  expect(html).not.toContain("<form");
});
