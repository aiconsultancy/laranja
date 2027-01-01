import { expect, test } from "bun:test";

import { type Brand, ConfigProvider, Console, Effect, Schema } from "effect";
import { FetchHttpClient } from "effect/http";

import { historyCommand } from "../src/hosts/release-history-cli.ts";
import { ReleaseHistory } from "../src/hosts/release-history.ts";
import {
  Generation,
  ReleaseRecord,
  Rollback,
  State,
  Switch,
} from "../src/release/index.ts";
import { fixture, owner, policy, sign, worker } from "./site-fixture.ts";

type Has<Name extends string, Value extends Brand.Brand<Name>> = Value;
export type HistoryContract = [
  Has<"ReleaseGeneration", NonNullable<Rollback["to"]>>,
  Has<"PrincipalId", (typeof Switch.Type)["by"]>,
  Has<
    "ReleaseSwitchTime",
    NonNullable<(typeof ReleaseRecord.Type)["switchedAt"]>
  >,
];

const decode = Schema.decodeUnknownSync(ReleaseHistory, {
  onExcessProperty: "error",
});
const start = Date.UTC(2027, 0, 1, 12);

function installation() {
  let time = start;
  const site = fixture(() => new Date((time += 1000)));
  const history = async (token = owner, query = "") => {
    const response = await site.call("/p/history" + query, undefined, token);
    expect(response.status).toBe(200);
    expect(response.headers.get("Cache-Control")).toBe("no-store");
    return decode(await response.json());
  };
  const release = async (html: string, generation: number) => {
    const candidate = await site.verified(html, generation);
    expect((await site.send(candidate.promote)).status).toBe(200);
    return candidate;
  };
  const rollback = async (generation: number, to?: number, token = owner) =>
    site.send(
      { action: "rollback", generation, ...(to === undefined ? {} : { to }) },
      token,
    );
  const live = async () => (await site.call("/")).text();
  return { ...site, history, release, rollback, live };
}

type Candidate = Awaited<ReturnType<ReturnType<typeof fixture>["verified"]>>;
const row = (
  generation: number,
  { artifactDigest, promote, register: { receipt } }: Candidate,
  switched: typeof Switch.Encoded,
  live?: number,
): (typeof ReleaseHistory.Encoded)["releases"][number] => ({
  generation,
  artifactDigest,
  evidence: promote.evidence,
  switched,
  switchedAt: start + generation * 1000,
  change: {
    changeId: receipt.changeId,
    head: receipt.head,
    verifier: "user:check",
  },
  ...(live === undefined
    ? {}
    : { rollback: { action: "rollback", generation: live, to: generation } }),
});

test("history names who switched each release and restores any earlier one", async () => {
  const { release, rollback, history, live, send } = installation();
  const first = await release("first", 0);
  const second = await release("second", 1);
  const third = await release("third", 2);
  expect((await rollback(3, 1, await sign("prod"))).status).toBe(200);
  expect(await live()).toBe("first");
  const { generation, releases, next } = await history();
  expect(next).toBeNull();
  expect(
    Schema.encodeSync(ReleaseHistory)({ generation, releases, next }),
  ).toEqual({
    generation: 4,
    next: null,
    releases: [
      row(4, first, { action: "rollback", by: "user:prod", restored: 1 }),
      row(3, third, { action: "promote", by: "user:owner" }, 4),
      row(2, second, { action: "promote", by: "user:owner" }, 4),
      // Restoring the bytes that are already live would change nothing.
      row(1, first, { action: "promote", by: "user:owner" }),
    ],
  });
  // A second rollback is possible, but only to a release someone chose.
  expect((await rollback(4)).status).toBe(409);
  const offer = releases[2]?.rollback;
  expect((await send(offer)).status).toBe(200);
  expect(await live()).toBe("second");
  expect((await history()).releases[0]).toMatchObject({
    generation: 5,
    switched: { action: "rollback", restored: 2 },
  });
});

test("a default rollback records the release it restored", async () => {
  const { release, rollback, history } = installation();
  await release("first", 0);
  await release("second", 1);
  expect((await rollback(2)).status).toBe(200);
  expect((await history()).releases[0]?.switched).toEqual(
    Schema.decodeSync(Switch)({
      action: "rollback",
      by: "user:owner",
      restored: 1,
    }),
  );
});

test("rollback refuses an impossible target and leaves production unchanged", async () => {
  const { release, rollback, values, live } = installation();
  const first = await release("first", 0);
  const second = await release("second", 1);
  const third = await release("third", 2);
  const before = values.get("release");
  for (const to of [0, 3, 4, 99])
    expect((await rollback(3, to)).status).toBe(409);
  expect((await rollback(2, 1)).status).toBe(409);
  expect((await rollback(3, -1)).status).toBe(400);
  values.delete("assets/" + first.artifactDigest);
  expect((await rollback(3, 1)).status).toBe(503);
  const proof = "verified/" + second.promote.evidence;
  const saved = values.get(proof);
  values.set(proof, (saved ?? "").replace("user:check", "user:other"));
  expect((await rollback(3, 2)).status).toBe(503);
  values.delete(proof);
  expect((await rollback(3, 2)).status).toBe(412);
  // A record cannot vouch for bytes that its evidence does not cover.
  values.set(
    "releases/1",
    JSON.stringify({
      generation: 1,
      artifactDigest: first.artifactDigest,
      evidence: third.promote.evidence,
      switched: null,
      switchedAt: null,
    }),
  );
  expect((await rollback(3, 1)).status).toBe(412);
  expect(values.get("release")).toBe(before);
  expect(await live()).toBe("third");
});

test("a production Admin without preview access can find and restore a release", async () => {
  const { release, rollback, history, call, env, live } = installation();
  await release("first", 0);
  await release("second", 1);
  await release("third", 2);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: policy.members.filter(
      (m) => m.principal !== "user:prod" || m.team === "prod",
    ),
  });
  const operator = await sign("prod");
  expect((await call("/p/handover", undefined, operator)).status).toBe(403);
  const offer = (await history(operator)).releases[2]?.rollback;
  expect(offer?.to).toBe(Generation.make(1));
  expect((await rollback(3, offer?.to, operator)).status).toBe(200);
  expect(await live()).toBe("first");
});

test("only production operators can restore, and readers see no offer", async () => {
  const { release, rollback, history, call, values } = installation();
  await release("first", 0);
  await release("second", 1);
  await release("third", 2);
  const before = values.get("release");
  // The build agent can read previews and production status, nothing more.
  const agent = await sign("");
  const view = await history(agent);
  expect(view.releases).toHaveLength(3);
  expect(view.releases.some((r) => r.rollback)).toBe(false);
  expect((await rollback(3, 1, agent)).status).toBe(403);
  for (const token of [await sign("reader"), ""]) {
    const denied = await call("/p/history", undefined, token);
    expect(denied.status).toBe(403);
    expect(await denied.text()).toBe("");
  }
  expect(values.get("release")).toBe(before);
});

test("an agent with the production role restores an earlier release unattended over MCP", async () => {
  const { release, call, env, live } = installation();
  await release("first", 0);
  await release("second", 1);
  await release("third", 2);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [
      ...policy.members,
      { principal: "service:bot.access", team: "ops" },
    ],
  });
  const agent = await sign("");
  const invoke = async (name: string, args: unknown) => {
    const response = await call(
      "/p/mcp",
      {
        jsonrpc: "2.0",
        id: 1,
        method: "tools/call",
        params: { name, arguments: args },
      },
      agent,
    );
    return Schema.decodeUnknownSync(
      Schema.Struct({
        result: Schema.Struct({ structuredContent: Schema.Unknown }),
      }),
    )(await response.json()).result.structuredContent;
  };
  const view = decode(await invoke("release_history", {}));
  const offer = view.releases.find(
    (r) => r.generation === Generation.make(1),
  )?.rollback;
  if (!offer) throw new Error("Missing rollback offer");
  const { action: _action, ...args } = offer;
  const state = Schema.decodeUnknownSync(State)(
    await invoke("rollback_release", args),
  );
  expect(state.generation).toBe(Generation.make(4));
  expect(await live()).toBe("first");
  const latest = decode(await invoke("release_history", {})).releases[0];
  expect<unknown>(latest?.switched).toEqual({
    action: "rollback",
    by: "service:bot.access",
    restored: 1,
  });
  expect(
    decode(await invoke("release_history", { before: 2 })).releases,
  ).toHaveLength(1);
});

test("history pages through every release without a gap", async () => {
  const { release, history } = installation();
  for (let i = 0; i < 12; i++) await release("site " + String(i), i);
  const first = await history();
  expect(first.releases.map((r) => Number(r.generation))).toEqual([
    12, 11, 10, 9, 8, 7, 6, 5, 4, 3,
  ]);
  expect(first.next).toBe(Generation.make(3));
  const rest = await history(owner, "?before=3");
  expect(rest.releases.map((r) => Number(r.generation))).toEqual([2, 1]);
  expect(rest.next).toBeNull();
  expect((await history(owner, "?before=1")).releases).toEqual([]);
  expect((await history(owner, "?before=500")).releases).toHaveLength(10);
});

test("history rejects a malformed page", async () => {
  const { call } = installation();
  for (const query of [
    "?before=-1",
    "?before=x",
    "?before=",
    "?before=99999999999999999999",
    "?before=1&before=2",
  ])
    expect((await call("/p/history" + query)).status).toBe(400);
});

test("a release never goes live without a record of the one it replaced", async () => {
  const { release, verified, send, env, history, values, live } =
    installation();
  await release("first", 0);
  const next = await verified("second", 1);
  const put = env.STORE.put.bind(env.STORE);
  env.STORE.put = async (key, body, options) => {
    if (key.startsWith("releases/")) throw new Error("storage unavailable");
    return put(key, body, options);
  };
  expect((await send(next.promote)).status).toBe(503);
  expect(await live()).toBe("first");
  env.STORE.put = async (key, body, options) => {
    const saved = await put(key, body, options);
    // Lose the reply after the switch. History must still name the caller.
    if (key === "release") throw new Error("reply lost");
    return saved;
  };
  expect((await send(next.promote)).status).toBe(503);
  env.STORE.put = put;
  expect(values.has("releases/1")).toBe(true);
  expect((await history()).releases[0]).toMatchObject({
    generation: 2,
    switched: { action: "promote", by: "user:owner" },
  });
  expect((await send(next.promote)).status).toBe(409);
});

test("racing releases leave one winner and one true record", async () => {
  const { release, verified, send, history, live, env } = installation();
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    members: [...policy.members, { principal: "user:second", team: "ops" }],
  });
  const rival = await sign("second");
  await release("first", 0);
  const a = await verified("from owner", 1);
  const b = await verified("from rival", 1);
  const results = await Promise.all([
    send(a.promote),
    send(b.promote, rival),
    send(a.promote, rival),
  ]);
  expect(results.map((r) => r.status).sort((x, y) => x - y)).toEqual([
    200, 409, 409,
  ]);
  const winner = results.findIndex((r) => r.status === 200);
  const { releases } = await history();
  expect(releases).toHaveLength(2);
  expect(releases[0]).toMatchObject({
    generation: 2,
    artifactDigest: [a, b, a][winner]?.artifactDigest,
    switched: { by: winner === 0 ? "user:owner" : "user:second" },
  });
  expect(await live()).toBe(winner === 1 ? "from rival" : "from owner");
});

test("an upgraded gateway reads and restores releases it did not record", async () => {
  const original = installation();
  await original.release("first", 0);
  await original.release("second", 1);
  // The earlier gateway wrote the same state with no record or actor.
  const { values, history, rollback, live, release } = installation();
  for (const [key, value] of original.values)
    if (!key.startsWith("releases/")) values.set(key, value);
  const { releases } = await history();
  expect(releases).toMatchObject([
    { generation: 2, switched: null, switchedAt: null },
    { generation: 1, switched: null, switchedAt: null },
  ]);
  expect(releases.map((r) => r.change)).toEqual(
    (await original.history()).releases.map((r) => r.change),
  );
  // Replacing the live release must not lose the one only the state names.
  await release("third", 2);
  expect((await history()).releases.map((r) => Number(r.generation))).toEqual([
    3, 2, 1,
  ]);
  expect((await rollback(3, 1)).status).toBe(200);
  expect(await live()).toBe("first");
  expect((await rollback(4, 2)).status).toBe(200);
  expect(await live()).toBe("second");
});

test("an operator can restore a saved release without losing the one before it", async () => {
  const original = installation();
  await original.release("first", 0);
  await original.release("second", 1);
  const saved = original.values.get("release") ?? "";
  await original.release("third", 2);
  // Follow the recovery guide: change only the generation, two above the last.
  const { values, history, rollback, live, release } = installation();
  for (const [key, value] of original.values) values.set(key, value);
  values.set("release", saved.replace('"generation":2', '"generation":5'));
  expect(await live()).toBe("second");
  const offers = async () =>
    (await history()).releases.map((r) => [Number(r.generation), !!r.rollback]);
  expect(await offers()).toEqual([
    [5, false],
    [4, true],
    [2, false],
    [1, true],
  ]);
  await release("fourth", 5);
  expect((await rollback(6, 4)).status).toBe(200);
  expect(await live()).toBe("first");
});

test("history offers the same bytes that a rollback restores", async () => {
  const { release, rollback, history, values, live } = installation();
  const first = await release("first", 0);
  const second = await release("second", 1);
  const third = await release("third", 2);
  // An operator restored older state, so this number already has a record.
  const record = values.get("releases/2") ?? "";
  values.set(
    "releases/2",
    record
      .replace(second.artifactDigest, first.artifactDigest)
      .replace(second.promote.evidence, first.promote.evidence),
  );
  const entry = (await history()).releases[1];
  expect(entry?.artifactDigest).toBe(second.artifactDigest);
  expect((await rollback(3, 2)).status).toBe(200);
  expect(await live()).toBe("second");
  expect(third.artifactDigest).not.toBe(second.artifactDigest);
});

test("a damaged record never blocks the next release or the dashboard", async () => {
  const { release, rollback, values, call, history, env } = installation();
  await release("first", 0);
  const get = env.STORE.get.bind(env.STORE);
  env.STORE.get = async (key) => {
    const item = await get(key);
    return item && key === "release"
      ? { ...item, customMetadata: { switched: "{" } }
      : item;
  };
  await release("second", 1);
  env.STORE.get = get;
  expect((await history()).releases[1]?.switched).toBeNull();
  await release("third", 2);
  // A later gateway may add fields before someone rolls it back.
  const saved = values.get("releases/1") ?? "";
  values.set("releases/1", saved.replace("{", '{"added":true,'));
  expect((await history()).releases).toHaveLength(3);
  const time = /"switchedAt":[0-9]+/;
  for (const damaged of [
    "{}",
    saved.replace('"generation":1', '"generation":2'),
    saved.replace(time, '"switchedAt":9000000000000000'),
  ]) {
    expect(damaged).not.toBe(saved);
    values.set("releases/1", damaged);
    expect((await history()).releases.map((r) => Number(r.generation))).toEqual(
      [3, 2],
    );
    expect((await rollback(3, 1)).status).toBe(409);
  }
  await release("fourth", 3);
  env.STORE.get = async (key) => {
    if (key.startsWith("releases/")) throw new Error("storage unavailable");
    return get(key);
  };
  expect((await call("/p/history")).status).toBe(503);
  const page = await call("/p/");
  expect(page.status).toBe(200);
  expect(await page.text()).toContain("Release history is unavailable");
});

test("unreadable evidence is not reported as missing", async () => {
  const { release, values, history, call } = installation();
  const first = await release("first", 0);
  await release("second", 1);
  values.delete("verified/" + first.promote.evidence);
  const entry = (await history()).releases[1];
  expect(entry?.change).toBeNull();
  expect(entry?.rollback).toBeUndefined();
  expect(await (await call("/p/")).text()).toContain("Evidence unavailable");
});

test("the dashboard lists releases and restores the one a person confirms", async () => {
  const { release, call, env, live } = installation();
  const empty = await (await call("/p/")).text();
  expect(empty).toContain("Releases will appear here");
  for (let i = 0; i < 11; i++) await release("site " + String(i), i);
  const page = await (await call("/p/")).text();
  expect(page).toContain("Promoted by user:owner");
  expect(page).toContain('href="/p/?before=2"');
  const older = await (await call("/p/?before=2")).text();
  expect(older).toContain("Generation 1");
  const command = [...older.matchAll(/name="command" value="([^"]+)"/g)]
    .map(([, value]) => (value ?? "").replaceAll("&quot;", '"'))
    .find((value) => value.includes('"to":1'));
  if (!command) throw new Error("Missing restore action");
  const body = new URLSearchParams({ command }).toString();
  const response = await worker.fetch(
    new Request("https://example.com/p/", {
      method: "POST",
      body,
      headers: {
        Origin: "https://example.com",
        "Sec-Fetch-Site": "same-origin",
        "Content-Type": "application/x-www-form-urlencoded",
        "Content-Length": String(body.length),
        "Cf-Access-Jwt-Assertion": owner,
      },
    }),
    env,
  );
  expect(response.status).toBe(303);
  expect(await live()).toBe("site 0");
  const viewer = await (await call("/p/", undefined, await sign(""))).text();
  expect(viewer).toContain("Rolled back to generation 1 by user:owner");
  expect(viewer).not.toContain("Confirm rollback");
});

test("the CLI reads the same history through Access", async () => {
  const { release, rollback, call, history, values } = installation();
  await release("first", 0);
  await release("second", 1);
  const expected = await history();
  const paths: string[] = [];
  const lines: unknown[] = [];
  const request = async (input: unknown) => {
    const url = new URL(String(input));
    paths.push(url.pathname + url.search);
    return call(url.pathname + url.search);
  };
  const run = (...args: string[]) =>
    historyCommand(["history", ...args]).pipe(
      Effect.provide(
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            LARANJA_ORIGIN: "https://example.com",
            LARANJA_ACCESS_JWT: owner,
          }),
        ),
      ),
      Effect.provideService(
        FetchHttpClient.Fetch,
        Object.assign(request, { preconnect: fetch.preconnect }),
      ),
      Effect.provideService(Console.Console, {
        ...console,
        log: (line: unknown) => lines.push(line),
      }),
    );
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* run("--json");
      yield* run("--before", "2");
      for (const args of [
        ["--before"],
        ["--before", "x"],
        ["2"],
        ["--json", "--json"],
      ])
        expect(yield* Effect.flip(run(...args))).toMatchObject({
          phase: "arguments",
        });
    }),
  );
  expect(paths).toEqual(["/p/history", "/p/history?before=2"]);
  expect(decode(JSON.parse(String(lines[0])))).toEqual(expected);
  expect(lines[1]).toBe(
    [
      "1",
      "promote",
      "user:owner",
      "2027-01-01T12:00:01.000Z",
      `CH-12 ${String(expected.releases[1]?.change?.head.slice(0, 12))} verified by user:check`,
      String(expected.releases[1]?.artifactDigest.slice(0, 12)),
      "restore: laranja rollback --generation 2 --to 1",
    ].join("  "),
  );

  // Cover a rollback, a release with no recorded caller, unreadable evidence
  // and a page that leads to older releases.
  expect((await rollback(2)).status).toBe(200);
  for (let i = 3; i < 11; i++) await release("site " + String(i), i);
  const [second] = (await history(owner, "?before=3")).releases;
  values.set(
    "releases/2",
    JSON.stringify({
      generation: 2,
      artifactDigest: second?.artifactDigest,
      evidence: "0".repeat(64),
      switched: null,
      switchedAt: null,
    }),
  );
  await Effect.runPromise(run());
  const page = String(lines[2]).split("\n");
  expect(page[0]).toStartWith("11 · live  promote  user:owner  ");
  expect(page[8]).toStartWith("3  rollback to 1  user:owner  ");
  expect(page[9]).toStartWith(
    "2  unrecorded  unknown  unknown time  evidence unavailable  ",
  );
  expect(page[10]).toBe("Older releases: laranja history --before 2");
  await Effect.runPromise(run("--before", "1"));
  expect(lines[3]).toBe("No releases recorded in this range.");
});
