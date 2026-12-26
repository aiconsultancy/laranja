import { expect, test } from "bun:test";

import type { OutcomeRelease } from "../src/hosts/outcome-record.ts";
import { draft, reader, studio, window } from "./outcome-studio-fixture.ts";
import { owner, policy, sign, worker } from "./site-fixture.ts";

const origin = "https://example.com";
const route = "/p/outcome";
const requestOutcome = (
  env: ReturnType<typeof studio>["env"],
  path: string,
  token = owner,
  fields?: ReadonlyArray<readonly [string, string]>,
  from = origin,
) => {
  const headers = new Headers({ "Cf-Access-Jwt-Assertion": token });
  if (!fields)
    return worker.fetch(new Request(origin + path, { headers }), env);
  const body = new URLSearchParams(
    fields.map(([key, value]) => [key, value]),
  ).toString();
  headers.set("Origin", from);
  headers.set("Sec-Fetch-Site", from === origin ? "same-origin" : "cross-site");
  headers.set("Content-Type", "application/x-www-form-urlencoded");
  headers.set("Content-Length", String(body.length));
  return worker.fetch(
    new Request(origin + path, { method: "POST", headers, body }),
    env,
  );
};

const pathFor = ({
  changeId,
  release,
  generation,
}: typeof OutcomeRelease.Type) =>
  `${route}?changeId=${encodeURIComponent(changeId)}&release=${release}&generation=${generation}`;

test("the production dashboard records C-24 and keeps the accepted shortfall at its original pin after rollback", async () => {
  const { env, promote, send, values } = studio();
  const { release } = await promote(draft, 0);
  const serving = values.get("release");
  const path = pathFor(release);
  const overview = await requestOutcome(env, "/p/");
  expect(await overview.text()).toContain(`href="${route}">Production outcome`);

  const current = await requestOutcome(env, route);
  expect(current.status).toBe(200);
  expect(current.headers.get("Cache-Control")).toBe("no-store");
  expect(current.headers.get("Content-Security-Policy")).toContain(
    "form-action 'self'",
  );
  const html = await current.text();
  expect(html).toContain("onboarding-completion");
  expect(html).toContain("57.5%");
  expect(html).toContain(
    `href="${path.replaceAll("&", "&amp;")}">Open pinned outcome`,
  );
  expect(html).toContain('name="action" value="record"');
  expect(html).not.toContain('value="accept"');

  const observation = [
    ["action", "record"],
    ["observedAt", new Date(window.end).toISOString().slice(0, -1)],
    ["percent", "52.00"],
  ] as const;
  expect(
    (
      await requestOutcome(
        env,
        path,
        owner,
        observation,
        "https://other.example.com",
      )
    ).status,
  ).toBe(403);
  expect((await requestOutcome(env, path, reader, observation)).status).toBe(
    403,
  );
  expect(
    (
      await requestOutcome(env, path, owner, [
        ...observation,
        ["actor", "user:other"],
      ])
    ).status,
  ).toBe(400);
  expect(
    (
      await requestOutcome(
        env,
        path,
        owner,
        observation.map(([key, value]) => [
          key,
          key === "observedAt" ? "2026-02-31T12:00" : value,
        ]),
      )
    ).status,
  ).toBe(400);
  const recorded = await requestOutcome(env, path, owner, observation);
  expect(recorded.status).toBe(303);
  expect(recorded.headers.get("Location")).toBe(path);

  const shortfall = await requestOutcome(env, path);
  const measured = await shortfall.text();
  expect(measured).toContain("Target missed");
  expect(measured).toContain("+2 pp · +4% relative");
  expect(measured).toContain("user:owner");
  expect(measured).toContain('name="action" value="accept"');
  const readOnly = await requestOutcome(env, path, reader);
  expect(readOnly.headers.get("Content-Security-Policy")).toContain(
    "form-action 'none'",
  );
  expect(await readOnly.text()).not.toContain("<form");

  const decision = [
    ["action", "accept"],
    ["observedAt", String(window.end)],
    ["valueBasisPoints", "5200"],
    ["reason", "Retain the improvement while we review <help> completion."],
  ] as const;
  expect((await requestOutcome(env, path, reader, decision)).status).toBe(403);
  expect(
    (
      await requestOutcome(env, path, owner, [
        ...decision,
        ["valueBasisPoints", "5000"],
      ])
    ).status,
  ).toBe(400);
  const accepted = await requestOutcome(env, path, owner, decision);
  expect(accepted.status).toBe(303);
  expect(accepted.headers.get("Location")).toBe(path);
  expect(values.get("release")).toBe(serving);

  await promote({ ...draft, changeId: "C-25" }, 1);
  expect((await send({ action: "rollback", generation: 2 })).status).toBe(200);
  expect((await requestOutcome(env, route)).status).toBe(404);
  const retained = await requestOutcome(env, path);
  expect(retained.status).toBe(200);
  const audit = await retained.text();
  expect(audit).toContain("Target missed");
  expect(audit).toContain("Shortfall accepted");
  expect(audit).toContain(
    "Retain the improvement while we review &lt;help&gt; completion.",
  );
  expect(audit).not.toContain("<form");
});

test("production read grants and proven window timing govern the outcome forms", async () => {
  const { env, promote } = studio(window.start);
  const { release } = await promote(draft, 0);
  const path = pathFor(release);
  const previewOnly = await sign("reader");
  expect(
    await (await requestOutcome(env, "/p/", previewOnly)).text(),
  ).not.toContain("Production outcome");
  expect((await requestOutcome(env, route, previewOnly)).status).toBe(403);
  expect((await requestOutcome(env, path, previewOnly)).status).toBe(403);
  expect((await requestOutcome(env, path + "&generation=2")).status).toBe(400);

  const unproven = await requestOutcome(env, path);
  expect(unproven.status).toBe(200);
  const html = await unproven.text();
  expect(html).toContain("Outcome unknown");
  expect(html).not.toContain("<form");

  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    changeScope: { organizationId: "unrelated", projectId: "welcome" },
  });
  const unrelated = await requestOutcome(env, route);
  expect(unrelated.status).toBe(404);
  expect(unrelated.headers.get("Location")).toBeNull();
  expect(await unrelated.text()).not.toContain(release.release);
});

test("the outcome page can show the maximum supported window date", async () => {
  const { env, promote } = studio();
  const goal = draft.outcomeGoal;
  await promote(
    {
      ...draft,
      outcomeGoal: {
        ...goal,
        metric: {
          ...goal.metric,
          window: { ...window, end: 8_640_000_000_000_000 },
        },
      },
    },
    0,
  );
  const page = await requestOutcome(env, route);
  expect(page.status).toBe(200);
  const html = await page.text();
  expect(html).toContain("Window open");
  expect(html).toContain("+275760-09-13 00:00:00 UTC");
  expect(html).not.toContain("<form");
});

test("a measurement form opened before a production change cannot record against either release", async () => {
  const { env, promote, values } = studio();
  const first = await promote(draft, 0);
  const oldPath = pathFor(first.release);
  const page = await requestOutcome(env, route);
  expect(await page.text()).toContain(
    `action="${oldPath.replaceAll("&", "&amp;")}"`,
  );

  const next = await promote({ ...draft, changeId: "C-25" }, 1);
  const snapshot = new Map(values);
  const submitted = await requestOutcome(env, oldPath, owner, [
    ["action", "record"],
    ["observedAt", new Date(window.end).toISOString().slice(0, -1)],
    ["percent", "52.00"],
  ]);
  expect(submitted.status).toBe(404);
  expect(values).toEqual(snapshot);
  const current = await requestOutcome(env, pathFor(next.release));
  expect(current.status).toBe(200);
  expect(await current.text()).toContain('name="action" value="record"');
});
