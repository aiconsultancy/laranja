import { expect, test } from "bun:test";
import { mkdtempSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  Clock,
  ConfigProvider,
  Console,
  Effect,
  Fiber,
  Layer,
  Schema,
  type Brand,
  Deferred,
} from "effect";
import { HttpClient, HttpClientResponse, FetchHttpClient } from "effect/http";
import { TestClock } from "effect/testing";

import proposal from "../examples/change.json" with { type: "json" };
import { image, sha } from "../src/hosts/build.ts";
import {
  CandidateCheckpoint,
  withCandidateCheck,
} from "../src/hosts/candidate-check.ts";
import {
  account,
  Probe,
  checkCandidate,
  cloud,
  checkRemoved,
  archivePair,
  Bucket,
  Origin,
  verifyPreview,
  executeRelease,
  fetchHandover,
  fetchPreviews,
  importPreview,
  provider,
  verifySelf,
} from "../src/hosts/cloud.ts";
import { recoveryReader } from "../src/hosts/environment-contract.ts";
import { Version } from "../src/hosts/gateway-version.ts";
import { localGit } from "../src/hosts/git.ts";
import { GithubRepository } from "../src/hosts/github-site.ts";
import { hostedChangeCommand } from "../src/hosts/hosted-change-cli.ts";
import { Comparison } from "../src/hosts/hosted-change.ts";
import { sourceId, bundleDigest, hash } from "../src/hosts/import-site.ts";
import { inspectProduction, measureSite } from "../src/hosts/measure-site.ts";
import { ObservationView } from "../src/hosts/observation.ts";
import {
  agreement,
  candidate as readPreviewCandidate,
  comparePreview,
  comparisonJson,
} from "../src/hosts/preview.ts";
import {
  heldEnvironmentCommand,
  projectCommand,
} from "../src/hosts/project-cli.ts";
import { publish } from "../src/hosts/publish.ts";
import {
  EvidenceId,
  Receipt,
  Report,
  Ticket,
  State,
  previewList,
} from "../src/hosts/release.ts";
import { SelfManifest } from "../src/hosts/self-build.ts";
import {
  approval,
  gatewayPreflight,
  GatewayBundle,
  selfUpdate,
} from "../src/hosts/self-update.ts";
import {
  BuildReceipt,
  Hosted,
  ServiceRoot,
  WorkerName,
} from "../src/preview-plan/index.ts";
import { Generation } from "../src/release/index.ts";
import {
  approval as environmentApproval,
  environmentSite,
  environmentView,
} from "./environment-client-fixture.ts";
import { heldGateway, heldWindow } from "./held-gateway-fixture.ts";
import { candidate, comparison, decision } from "./hosted-client-fixture.ts";
import {
  fixture,
  owner,
  policy,
  sign,
  worker as siteGateway,
} from "./site-fixture.ts";

const bytes = Buffer.from("bundled");
const receipt = Schema.decodeUnknownSync(BuildReceipt)({
  proposal,
  proposalDigest: sha("proposal"),
  head: "a".repeat(40),
  root: "web",
  artifactDigest: sha("site"),
  build: { fingerprint: sha("source"), moduleDigest: sha(bytes), reused: true },
  nextAction: "publish-preview",
});
const files = [{ name: "index.html", bytes: Buffer.from("site") }] as const;
const servingVersion = Version.make("11111111-1111-1111-1111-111111111111");
const previousVersion = Version.make("22222222-2222-2222-2222-222222222222");
const gatewayOrigin = Origin.make("https://gateway.example.org");

function captureLog(logger: Console.Console, output: unknown[]) {
  return new Proxy(logger, {
    get(target, property, receiver): unknown {
      if (property === "log")
        return (...args: unknown[]) => output.push(...args);
      return Reflect.get(target, property, receiver);
    },
  });
}

test("hosted Change CLI validates comparison replies and sends the exact protected commands", async () => {
  const directory = mkdtempSync(join(tmpdir(), "laranja-hosted-change-"));
  try {
    const workspace = join(directory, "workspace.json");
    const pin = comparison.candidates[0].pin;
    const cleanChange = {
      scope: comparison.scope,
      changeId: proposal.changeId,
      proposals: [{ proposal, proposalDigest: comparison.proposalDigest }],
      candidates: [candidate],
      legacyImports: [],
      evidence: [],
      selections: [],
    };
    writeFileSync(
      workspace,
      JSON.stringify({
        connection: "local fixture only",
        change: {
          ...cleanChange,
          legacyImports: [
            {
              scope: comparison.scope,
              sourceId: "github-" + "f".repeat(24),
              root: ".",
            },
          ],
          evidence: [
            {
              pin,
              kind: "outcome",
              detail: "Local note",
              artifactDigest: null,
            },
          ],
          selections: [
            { pin, selectedBy: "local-reviewer", reason: "Local decision" },
          ],
        },
      }),
    );
    const requests: {
      method: string | undefined;
      url: string;
      body: unknown;
    }[] = [];
    const output: unknown[] = [];
    const logger = await Effect.runPromise(Console.Console);
    let response: () => Response = () => Response.json(comparison);
    const mock = Object.assign(
      async (url: unknown, init?: RequestInit) => {
        const headers = new Headers(init?.headers);
        expect(headers.get("CF-Access-Client-Id")).toBe("fixture.access");
        expect(headers.get("CF-Access-Client-Secret")).toBe("fixture");
        expect(init?.redirect).toBe("error");
        expect(init?.cache).toBe("no-store");
        const post = init?.method === "POST";
        expect(headers.get("X-Laranja-Command")).toBe(post ? "1" : null);
        expect(headers.get("X-Laranja-Previews")).toBe("1");
        expect(headers.get("X-Laranja-History")).toBe("1");
        if (post)
          expect(headers.get("content-type")).toContain("application/json");
        requests.push({
          method: init?.method,
          url: String(url),
          body: post ? await new Response(init.body).json() : undefined,
        });
        return response();
      },
      { preconnect: fetch.preconnect },
    );
    const run = (args: readonly string[]) =>
      hostedChangeCommand(args).pipe(
        Effect.provideService(Console.Console, captureLog(logger, output)),
        Effect.provideService(FetchHttpClient.Fetch, mock),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              LARANJA_ORIGIN: gatewayOrigin,
              LARANJA_CLIENT_ID: "fixture.access",
              LARANJA_CLIENT_SECRET: "fixture",
            }),
          ),
        ),
      );
    const decide = [
      decision.changeId,
      decision.candidateId,
      String(decision.expected),
      decision.review,
      decision.reason,
    ];
    const approval = {
      by: "user:admin",
      reason: decision.reason,
      revision: pin.revision,
      generation: pin.generation,
    };
    const approved = {
      ...comparison,
      sequence: 2,
      review: "b".repeat(64),
      candidates: [
        {
          ...comparison.candidates[0],
          approval,
          approvalStatus: "current",
          blockers: [],
          nextActions: ["select"],
        },
      ],
    };
    const selected = {
      ...approved,
      selection: {
        ...approval,
        by: "service:bot.access",
        candidateId: pin.candidateId,
        current: true,
      },
    };
    const results = [comparison, approved, selected, comparison];
    const pending = results.slice();
    response = () => Response.json(pending.shift());
    for (const command of [
      ["compare", decision.changeId, "--json"],
      ["approve", ...decide],
      ["select", ...decide, "--json"],
      ["sync", workspace, "0"],
    ])
      await Effect.runPromise(run(command));
    expect(
      output.map((value) =>
        Schema.decodeSync(Schema.fromJsonString(Schema.Unknown))(String(value)),
      ),
    ).toEqual(results);
    const endpoint = gatewayOrigin + "/p/change";
    expect(requests).toEqual([
      {
        method: "GET",
        url: endpoint + "?changeId=" + decision.changeId,
        body: undefined,
      },
      {
        method: "POST",
        url: endpoint,
        body: { ...decision, action: "approve" },
      },
      {
        method: "POST",
        url: endpoint,
        body: { ...decision, action: "select" },
      },
      {
        method: "POST",
        url: endpoint,
        body: { action: "sync", expected: 0, change: cleanChange },
      },
    ]);

    const invalid = await run(["approve", ...decide.slice(0, -2)]).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(invalid.phase).toBe("arguments");
    expect(requests).toHaveLength(4);
    response = () => new Response("private failure detail", { status: 409 });
    const conflict = await run(["select", ...decide]).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(conflict.phase).toBe("conflict");
    expect(requests).toHaveLength(5);
    response = () =>
      Response.json({
        ...comparison,
        proposal: { ...proposal, changeId: "C-25" },
      });
    const mismatch = await run(["compare", decision.changeId]).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(mismatch.phase).toBe("release");
    response = () => Response.json({ ...comparison, extra: "unexpected" });
    const malformed = await run(["compare", decision.changeId]).pipe(
      Effect.flip,
      Effect.runPromise,
    );
    expect(malformed.phase).toBe("release");
    for (const result of [
      comparison,
      approved,
      { ...selected, selection: { ...selected.selection, current: false } },
    ]) {
      response = () => Response.json(result);
      const unconfirmed = await run(["select", ...decide]).pipe(
        Effect.flip,
        Effect.runPromise,
      );
      expect(unconfirmed.phase).toBe("release");
    }
    expect(output).toHaveLength(4);
  } finally {
    rmSync(directory, { recursive: true });
  }
});

test("environment CLI reads the gateway and submits the reviewed action once", async () => {
  const directory = mkdtempSync(join(tmpdir(), "laranja-environment-"));
  try {
    const file = join(directory, "action.json");
    writeFileSync(file, JSON.stringify(environmentApproval));
    const { bindings, inputs } = environmentSite();
    const { STORE, ACCESS_POLICY } = bindings;
    let target: ReturnType<typeof fixture>["env"] = bindings;
    let injected: unknown;
    let expire = false;
    let requests = 0;
    const deadline = 100;
    let now = deadline - 1;
    const lines: unknown[] = [];
    const logger = await Effect.runPromise(Console.Console);
    const endpoint = Object.assign(
      async (url: unknown, init?: RequestInit) => {
        const request = new Request(String(url), init);
        requests++;
        expect(request.url).toBe(gatewayOrigin + "/p/project");
        expect(request.headers.get("Cookie")).toBe("CF_Authorization=" + owner);
        request.headers.set("Cf-Access-Jwt-Assertion", owner);
        request.headers.set(
          "Content-Length",
          String((await request.clone().arrayBuffer()).byteLength),
        );
        if (injected) return Response.json(injected);
        return siteGateway.fetch(request, target);
      },
      { preconnect: fetch.preconnect },
    );
    const invoke = <E>(
      command: Effect.Effect<
        void,
        E,
        Effect.Services<ReturnType<typeof projectCommand>>
      >,
      origin = gatewayOrigin,
    ) =>
      command.pipe(
        Effect.provideService(Console.Console, captureLog(logger, lines)),
        Effect.provideService(FetchHttpClient.Fetch, endpoint),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              LARANJA_ACCESS_JWT: owner,
              LARANJA_ORIGIN: origin,
            }),
          ),
        ),
      );
    const run = (...args: string[]) =>
      invoke(projectCommand(["environment", ...args, "--json"]));
    const clock = await Effect.runPromise(Clock.Clock);
    let broken = false;
    const held = (...args: string[]) => {
      let closed = false;
      return invoke(
        heldEnvironmentCommand(["environment", ...args, "--json"], {
          [recoveryReader]: true,
          window: heldWindow(clock),
          expected: heldGateway,
          refuse: () => {
            closed = true;
          },
          read: Effect.sync(() => {
            if (expire) now = deadline;
            return injected;
          }),
          current: () => {
            if (broken) throw new Error("private-token");
            return !closed && now < deadline;
          },
          write: (line) => {
            lines.push(line);
          },
        }),
        Origin.make("https://unrelated.example.org"),
      );
    };
    await Effect.runPromise(run("get"));
    await Effect.runPromise(run("act", file));
    const replay = await run("act", file).pipe(Effect.flip, Effect.runPromise);
    expect(replay.phase).toBe("conflict");
    target = { STORE, ACCESS_POLICY };
    const disabled = await run("get").pipe(Effect.flip, Effect.runPromise);
    expect(disabled.phase).toBe("access");
    injected = heldGateway;
    expect((await run("get").pipe(Effect.flip, Effect.runPromise)).phase).toBe(
      "release",
    );
    const ordinaryRequests = requests;
    broken = true;
    expect((await held("get").pipe(Effect.flip, Effect.runPromise)).phase).toBe(
      "conflict",
    );
    broken = false;
    await Effect.runPromise(held("get"));
    for (const invalid of [
      environmentView,
      { ...heldGateway, operator: "private-token" },
    ]) {
      injected = invalid;
      expect(
        (await held("get").pipe(Effect.flip, Effect.runPromise)).phase,
      ).toBe("release");
    }
    expect(
      (await held("act", file).pipe(Effect.flip, Effect.runPromise)).phase,
    ).toBe("arguments");
    for (const patch of [
      { scope: "studio/other/production" },
      { incidentEvidence: heldGateway.evidence },
      { current: heldGateway.planId },
      { operation: "another" },
      { generation: 2 },
      { recordedAt: heldGateway.recordedAt + 1 },
      {
        gateway: {
          ...heldGateway.gateway,
          restored: {
            ...heldGateway.gateway.restored,
            deployment: "59ee3f55-58fe-4ee2-9f1d-1274acb26bf9",
          },
        },
      },
    ]) {
      injected = { ...heldGateway, ...patch };
      expect(
        (await held("get").pipe(Effect.flip, Effect.runPromise)).phase,
      ).toBe("conflict");
    }
    injected = heldGateway;
    expire = true;
    expect((await held("get").pipe(Effect.flip, Effect.runPromise)).phase).toBe(
      "conflict",
    );
    expect(now).toBe(deadline);
    expect(requests).toBe(ordinaryRequests);
    expect(inputs).toEqual([{}, environmentApproval, environmentApproval]);
    expect(lines).toHaveLength(3);
    const decode = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Unknown),
    );
    expect(decode(lines[2])).toEqual(heldGateway);
    expect(decode(lines[0])).toEqual(environmentView);
    expect(decode(lines[1])).toMatchObject({ phase: "approved", actions: [] });
  } finally {
    rmSync(directory, { recursive: true, force: true });
  }
});

test("the held CLI closes the shared window on changed replies and late failures", async () => {
  for (const [failure, phase] of [
    ["changed", "conflict"],
    ["malformed", "release"],
    ["grant", "conflict"],
    ["sink", "output"],
  ] as const) {
    let open = true;
    let reads = 0;
    const lines: string[] = [];
    const command = heldEnvironmentCommand(["environment", "get"], {
      [recoveryReader]: true,
      window: heldWindow(await Effect.runPromise(Clock.Clock)),
      expected: heldGateway,
      refuse() {
        expect(this.expected).toBe(heldGateway);
        open = false;
      },
      current: () => {
        if (open && reads && failure === "grant") throw new Error("grant");
        return open;
      },
      read: Effect.sync(() => {
        if (++reads === 1 && failure === "changed")
          return { ...heldGateway, incidentEvidence: heldGateway.evidence };
        if (failure === "malformed") return {};
        return heldGateway;
      }),
      write: (line) => {
        if (failure === "sink") throw new Error("sink");
        lines.push(line);
      },
    });
    expect((await command.pipe(Effect.flip, Effect.runPromise)).phase).toBe(
      phase,
    );
    expect(open).toBe(false);
    expect((await command.pipe(Effect.flip, Effect.runPromise)).phase).toBe(
      "conflict",
    );
    expect(reads).toBe(1);
    expect(lines).toEqual([]);
  }
});

test("observation CLI returns the gateway's next action for the authenticated caller", async () => {
  const { env, send, verified, call } = fixture();
  const { promote } = await verified("welcome", 0);
  expect((await send(promote)).status).toBe(200);
  env.ACCESS_POLICY = JSON.stringify({
    ...policy,
    changeScope: { organizationId: "studio", projectId: "site" },
    members: [...policy.members, { principal: "user:check", team: "build" }],
  });
  const lines: unknown[] = [];
  const logger = await Effect.runPromise(Console.Console);
  for (const [token, nextAction] of [
    [owner, "ask-verifier"],
    [await sign("check"), "probe"],
  ] as const) {
    const endpoint = Object.assign(
      async (url: unknown, init?: RequestInit) => {
        expect(String(url)).toBe("https://example.com/p/project");
        expect(new Headers(init?.headers).get("Cookie")).toBe(
          "CF_Authorization=" + token,
        );
        return call("/p/project", await new Response(init?.body).json(), token);
      },
      { preconnect: fetch.preconnect },
    );
    await Effect.runPromise(
      projectCommand(["observation", "get", "--json"]).pipe(
        Effect.provideService(Console.Console, captureLog(logger, lines)),
        Effect.provideService(FetchHttpClient.Fetch, endpoint),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              LARANJA_ACCESS_JWT: token,
              LARANJA_ORIGIN: "https://example.com",
            }),
          ),
        ),
      ),
    );
    const decoded = Schema.decodeUnknownSync(
      Schema.fromJsonString(Schema.Unknown),
    )(lines.at(-1));
    expect(decoded).toMatchObject({
      status: "unknown",
      reason: "missing",
      nextAction,
    });
  }
  expect(lines).toHaveLength(2);
});

test("release handover uses a protected GET and validates the shared reply", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const key = "a".repeat(32);
      const preview = {
        changeId: "CH-12",
        version: 1,
        proposalDigest: sha("proposal"),
        head: "b".repeat(40),
        root: ".",
        key,
        artifactDigest: sha("site"),
        expires: 1797776100000,
        url: gatewayOrigin + "/p/" + key + "/",
        evidence: null,
        outcome: "unknown",
        blockers: ["evidence-missing"],
        nextActions: ["review-outcome"],
      };
      const handover = {
        previews: [preview],
        production: {
          generation: 0,
          current: null,
          previous: null,
          rollbackEligible: false,
        },
        observation: "unknown",
      };
      const read = (response: Response) =>
        fetchHandover.pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                LARANJA_ORIGIN: gatewayOrigin,
                LARANJA_CLIENT_ID: "fixture.access",
                LARANJA_CLIENT_SECRET: "fixture",
              }),
            ),
          ),
          Effect.provideService(
            FetchHttpClient.Fetch,
            Object.assign(
              async (url: unknown, init?: RequestInit) => {
                expect(String(url)).toBe(gatewayOrigin + "/p/handover");
                expect(init?.method).toBe("GET");
                expect(init?.redirect).toBe("error");
                expect(init?.cache).toBe("no-store");
                expect(init?.body).toBeUndefined();
                const headers = new Headers(init?.headers);
                expect(headers.get("CF-Access-Client-Id")).toBe(
                  "fixture.access",
                );
                expect(headers.get("CF-Access-Client-Secret")).toBe("fixture");
                expect(headers.get("X-Laranja-Command")).toBeNull();
                return response;
              },
              { preconnect: fetch.preconnect },
            ),
          ),
        );

      expect<unknown>(yield* read(Response.json(handover))).toEqual(handover);
      for (const status of [401, 403]) {
        expect(
          yield* Effect.flip(read(new Response("private detail", { status }))),
        ).toMatchObject({ phase: "access" });
      }
      for (const response of [
        Response.redirect("https://login.example.org/"),
        new Response("private detail", { status: 503 }),
        new Response("{"),
        Response.json({ ...handover, observation: "healthy" }),
        Response.json({ ...handover, private: "private detail" }),
        ...[
          "https://elsewhere.example.org/p/" + key + "/",
          gatewayOrigin + "/p/" + "c".repeat(32) + "/",
          preview.url + "?redirect=elsewhere",
          preview.url.slice(0, -1),
        ].map((url) =>
          Response.json({ ...handover, previews: [{ ...preview, url }] }),
        ),
      ]) {
        expect(yield* Effect.flip(read(response))).toMatchObject({
          phase: "handover",
        });
      }
    }),
  ));

const verifyAtGateway = (
  respond: (signal: AbortSignal | undefined) => Response,
) =>
  verifySelf(servingVersion).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          LARANJA_ORIGIN: gatewayOrigin,
          LARANJA_CLIENT_ID: "fixture.access",
          LARANJA_CLIENT_SECRET: "fixture",
        }),
      ),
    ),
    Effect.provideService(
      FetchHttpClient.Fetch,
      Object.assign(
        async (input: string | URL | Request, init?: RequestInit) => {
          const url = input instanceof Request ? input.url : input.toString();
          expect(url).toBe(gatewayOrigin + "/p/gateway-version");
          expect(init?.method).toBe("GET");
          expect(init?.redirect).toBe("error");
          expect(init?.cache).toBe("no-store");
          const headers = new Headers(init?.headers);
          expect(headers.get("CF-Access-Client-Id")).toBe("fixture.access");
          expect(headers.get("CF-Access-Client-Secret")).toBe("fixture");
          expect(headers.get("Authorization")).toBeNull();
          return respond(init?.signal ?? undefined);
        },
        { preconnect: fetch.preconnect },
      ),
    ),
  );

for (const [label, disruption] of [
  ["old version", () => Response.json({ version: previousVersion })],
  ["old route", () => new Response(null, { status: 404 })],
  [
    "Cloudflare propagation",
    () => new Response("error code: 1104", { status: 500 }),
  ],
] as const) {
  test("verify-self restarts the observation after " + label, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let calls = 0;
        const result = yield* verifyAtGateway(() =>
          ++calls === 4
            ? disruption()
            : Response.json({ version: servingVersion }),
        ).pipe(Effect.forkChild);
        yield* TestClock.adjust("9999 millis");
        expect(calls).toBe(8);
        yield* TestClock.adjust("1 millis");
        expect(yield* Fiber.join(result)).toEqual({
          observation: "gateway-version",
          origin: gatewayOrigin,
          version: servingVersion,
          consecutiveMatches: 5,
          minimumObservationMillis: 5000,
        });
        expect(calls).toBe(9);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );
}

for (const [label, rejected] of [
  ["401", () => new Response(null, { status: 401 })],
  ["403", () => new Response(null, { status: 403 })],
  ["redirect", () => Response.redirect("https://login.example.org/", 302)],
  ["malformed JSON", () => new Response("{")],
  ["invalid version", () => Response.json({ version: "invalid" })],
  [
    "extra fields",
    () => Response.json({ version: servingVersion, other: true }),
  ],
  [
    "oversized body",
    () =>
      new Response(
        JSON.stringify({ version: servingVersion }) + " ".repeat(256),
      ),
  ],
  [
    "unrecognised server error",
    () => new Response("server error", { status: 500 }),
  ],
] as const) {
  test("verify-self stops immediately on " + label, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        let calls = 0;
        const result = yield* verifyAtGateway(() => {
          calls++;
          return rejected();
        }).pipe(Effect.flip);
        expect(result.phase).toBe("verify-self");
        expect(calls).toBe(1);
      }),
    ),
  );
}

test("verify-self bounds the number of propagation reads", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let calls = 0;
      const result = yield* verifyAtGateway(() => {
        calls++;
        return Response.json({ version: previousVersion });
      }).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("20 seconds");
      expect((yield* Fiber.join(result)).phase).toBe("verify-self");
      expect(calls).toBe(16);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("verify-self aborts a stalled response at its deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      let requestSignal: AbortSignal | undefined;
      let cancelled = false;
      const result = yield* verifyAtGateway((signal) => {
        requestSignal = signal;
        return new Response(
          new ReadableStream({
            cancel() {
              cancelled = true;
            },
          }),
        );
      }).pipe(Effect.flip, Effect.forkChild);
      yield* TestClock.adjust("25 seconds");
      expect((yield* Fiber.join(result)).phase).toBe("verify-self");
      expect(requestSignal?.aborted).toBe(true);
      expect(cancelled).toBe(true);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("a cloud receipt accepts only the generated Worker and workers.dev URL shapes", () => {
  const worker = "laranja-" + "a".repeat(32);
  const hosted = { worker, url: "https://" + worker + ".example.workers.dev/" };
  const decoded = Schema.decodeSync(Hosted)(hosted);
  expect(Schema.encodeSync(Hosted)(decoded)).toEqual(hosted);
  expect(Schema.is(WorkerName)("production")).toBe(false);
  expect(Schema.is(Hosted)({ ...hosted, url: hosted.url + "other" })).toBe(
    false,
  );
});

for (const scenario of [
  "success",
  "lost-delete",
  "retry",
  "collision",
  "enable",
  "cleanup",
  "replaced",
  "upload",
  "mismatch",
  "tamper",
] as const) {
  test("Cloudflare lifecycle · " + scenario, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const calls: string[] = [];
        let tag: string | undefined;
        let deletes = 0;
        const observed = yield* Deferred.make<void>();
        const client = HttpClient.make((request, url) =>
          Effect.gen(function* () {
            const reply = (response: Response) =>
              HttpClientResponse.fromWeb(request, response);
            calls.push(request.method);
            if (url.hostname !== "api.cloudflare.com") {
              expect(request.headers["authorization"]).toBeUndefined();
              expect(url.hostname).toEndWith(".example.workers.dev");
              if (scenario === "mismatch")
                return reply(new Response("wrong bytes"));
              yield* Deferred.succeed(observed, undefined);
              return reply(new Response("site"));
            }
            expect(request.headers["authorization"]).toBe("Bearer fake");
            if (request.method === "GET" && url.pathname.endsWith("/subdomain"))
              return reply(
                Response.json({
                  success: true,
                  result: { subdomain: "example" },
                }),
              );
            if (request.method === "GET" && tag)
              return reply(
                Response.json({
                  success: true,
                  result: {
                    tags: [
                      scenario === "replaced" && calls.includes("POST")
                        ? "other"
                        : tag,
                    ],
                  },
                }),
              );
            if (request.method === "GET" && scenario !== "collision")
              return reply(
                Response.json(
                  { success: false, errors: [{ code: 10007 }] },
                  { status: 404 },
                ),
              );
            if (request.method === "PUT") {
              expect(request.body._tag).toBe("FormData");
              if (request.body._tag === "FormData") {
                const meta = request.body.formData.get("metadata");
                if (meta instanceof Blob)
                  tag = (yield* Effect.promise(() => meta.text())).match(
                    /laranja-preview-[0-9a-f]{32}/,
                  )?.[0];
                expect(tag).toBeDefined();
                const module = request.body.formData.get("worker.mjs");
                expect(module).toBeInstanceOf(Blob);
                if (module instanceof Blob)
                  expect(yield* Effect.promise(() => module.text())).toBe(
                    "bundled",
                  );
              }
            }
            if (
              (request.method === "PUT" && scenario === "upload") ||
              (request.method === "POST" && scenario === "enable") ||
              (request.method === "DELETE" && scenario === "cleanup")
            )
              return reply(Response.json({ success: false }, { status: 403 }));
            if (request.method === "DELETE") {
              deletes++;
              if (scenario === "retry" && deletes === 1)
                return reply(
                  Response.json({ success: false }, { status: 503 }),
                );
              tag = undefined;
              if (scenario === "lost-delete")
                return reply(new Response("truncated", { status: 502 }));
            }
            return reply(Response.json({ success: true }));
          }),
        );
        const layer = provider.pipe(
          Layer.provide(Layer.succeed(HttpClient.HttpClient, client)),
        );
        const stop = Deferred.await(observed).pipe(Effect.delay("10 millis"));
        const attempt = publish(
          receipt,
          scenario === "tamper" ? Buffer.from("bad") : bytes,
          files,
          true,
          stop,
        ).pipe(
          Effect.provide(
            Layer.merge(
              layer,
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
                  CLOUDFLARE_API_TOKEN: "fake",
                }),
              ),
            ),
          ),
        );
        if (
          scenario === "success" ||
          scenario === "retry" ||
          scenario === "lost-delete"
        )
          yield* attempt;
        else
          expect((yield* Effect.flip(attempt)).phase).toBe(
            scenario === "mismatch"
              ? "verify"
              : scenario === "tamper"
                ? "store"
                : scenario === "cleanup" || scenario === "replaced"
                  ? "cleanup"
                  : "publish",
          );
        if (scenario === "tamper") expect(calls).toEqual([]);
        else if (scenario === "collision")
          expect(calls).toEqual(["GET", "GET"]);
        else
          expect(calls).toEqual([
            "GET",
            "GET",
            "PUT",
            ...(scenario === "upload" ? [] : ["GET", "POST"]),
            ...(scenario === "enable" || scenario === "upload" ? [] : ["GET"]),
            "GET",
            ...(scenario === "replaced" ? [] : ["DELETE"]),
            ...(scenario === "retry" ? ["GET", "GET", "DELETE"] : []),
            ...(scenario === "replaced" || scenario === "cleanup"
              ? []
              : ["GET"]),
          ]);
      }).pipe(Effect.scoped),
    ),
  );
}

for (const actor of ["user", "agent", "mixed", "none"] as const) {
  test("persistent release credentials · " + actor, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const site = "https://site.example.org";
        const config = {
          LARANJA_ORIGIN: site,
          ...(actor === "user" || actor === "mixed"
            ? { LARANJA_ACCESS_JWT: "test.app.token" }
            : {}),
          ...(actor === "agent" || actor === "mixed"
            ? {
                LARANJA_CLIENT_ID: "bot.access",
                LARANJA_CLIENT_SECRET: "test-only",
              }
            : {}),
          LARANJA_TOKEN: "ignored",
        };
        const digest = BuildReceipt.fields.artifactDigest.make(
          sha("index.html " + sha("site") + "\n"),
        );
        const evidence = EvidenceId.make("f".repeat(64));
        let failVerification = false;
        const calls: string[] = [];
        const key = "b".repeat(32);
        const client = HttpClient.make((req, url) =>
          Effect.sync(() => {
            calls.push(url.pathname);
            expect(url.origin).toBe(site);
            const protectedPath =
              url.pathname.startsWith("/p/") || url.pathname === "/_release";
            expect(req.headers["cf-access-client-secret"]).toBe(
              protectedPath && actor === "agent" ? "test-only" : undefined,
            );
            expect(req.headers["cf-access-client-id"]).toBe(
              protectedPath && actor === "agent" ? "bot.access" : undefined,
            );
            expect(req.headers["cookie"]).toBe(
              protectedPath && actor === "user"
                ? "CF_Authorization=test.app.token"
                : undefined,
            );
            expect(req.headers["authorization"]).toBeUndefined();
            if (req.method === "POST")
              expect(req.headers["x-laranja-command"]).toBe("1");
            const result =
              req.method === "POST"
                ? Response.json(
                    calls.length === 1
                      ? { artifactDigest: digest, key, expires: 1000 }
                      : {
                          current: digest,
                          currentEvidence: evidence,
                          previous: null,
                          generation: 1,
                        },
                  )
                : url.pathname.endsWith("css")
                  ? new Response(null, { status: 404 })
                  : failVerification
                    ? new Response(null, { status: 503 })
                    : new Response("site");
            return HttpClientResponse.fromWeb(req, result);
          }),
        );
        const layer = Layer.merge(
          Layer.succeed(HttpClient.HttpClient, client),
          ConfigProvider.layer(ConfigProvider.fromUnknown(config)),
        );
        const attempt = executeRelease({
          action: "preview",
          artifactDigest: digest,
          html: "c2l0ZQ==",
          css: null,
        }).pipe(Effect.provide(layer));
        if (actor === "mixed" || actor === "none") {
          yield* Effect.flip(attempt);
          expect(calls).toEqual([]);
          return;
        }
        const result = yield* attempt;
        if (!("key" in result)) return yield* Effect.die("Missing preview");
        expect(result).not.toHaveProperty("transfer");
        yield* executeRelease({
          action: "promote",
          candidateHead: receipt.head,
          evidence,
          key: result.key,
          generation: State.fields.generation.make(0),
        }).pipe(Effect.provide(layer));
        expect(calls).toEqual([
          "/_release",
          "/p/" + key + "/",
          "/p/" + key + "/styles.css",
          "/_release",
          "/",
          "/styles.css",
        ]);
        calls.length = 0;
        failVerification = true;
        expect(yield* Effect.flip(attempt)).toMatchObject({ phase: "release" });
      }),
    ),
  );
}
test("watch verifies served files before recording and retries only a contended receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { values, env } = fixture();
      const bot = yield* Effect.promise(() => sign(""));
      const report = yield* Schema.decodeEffect(Report)({
        changeId: "CH-12",
        version: 1,
        head: "1".repeat(40),
        root: "site",
        proposalDigest: "c".repeat(64),
      });
      let corrupt = true;
      let uploads = 0;
      const paths: string[] = [];
      const client = HttpClient.make((req, url) =>
        Effect.promise(async () => {
          paths.push(url.pathname);
          const body =
            req.body._tag === "Uint8Array" ? req.body.text : undefined;
          if (body?.includes('"html":')) uploads++;
          const headers = new Headers(req.headers);
          headers.set("Cf-Access-Jwt-Assertion", bot);
          if (body)
            headers.set(
              "Content-Length",
              String(new TextEncoder().encode(body).length),
            );
          const response = await siteGateway.fetch(
            new Request(url.href, {
              headers,
              method: req.method,
              ...(body ? { body } : {}),
            }),
            env,
          );
          return HttpClientResponse.fromWeb(
            req,
            corrupt && req.method === "GET" && response.status === 200
              ? new Response("wrong")
              : response,
          );
        }),
      );
      const layer = Layer.merge(
        Layer.succeed(HttpClient.HttpClient, client),
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({
            LARANJA_ORIGIN: "https://example.com",
            LARANJA_CLIENT_ID: "bot.access",
            LARANJA_CLIENT_SECRET: "test-only",
          }),
        ),
      );
      const publish = (revision: typeof Report.Type) =>
        executeRelease({
          action: "watch",
          report: revision,
          artifactDigest: Ticket.fields.artifactDigest.make(
            sha("index.html " + sha("a") + "\n"),
          ),
          html: "YQ==",
          css: null,
        }).pipe(Effect.provide(layer));
      const attempt = publish(report);
      expect(yield* Effect.flip(attempt)).toMatchObject({ phase: "verify" });
      expect(paths).toHaveLength(4);
      expect(uploads).toBe(1);
      expect(values.has("receipts")).toBe(false);
      corrupt = false;
      paths.length = 0;
      const put = env.STORE.put.bind(env.STORE);
      let busy = true;
      env.STORE.put = async (key, body, options) => {
        if (key === "receipts" && busy) {
          busy = false;
          return null;
        }
        return put(key, body, options);
      };
      const result = yield* attempt;
      if (!("key" in result)) return yield* Effect.die("Missing ticket");
      expect(paths).toEqual([
        "/_release",
        "/p/" + result.key + "/",
        "/p/" + result.key + "/styles.css",
        "/_release",
        "/_release",
      ]);
      expect(uploads).toBe(1);
      expect(values.get("receipts")).toContain(report.head);
      const listed = yield* fetchPreviews().pipe(Effect.provide(layer));
      expect(result).toMatchObject({ transfer: "reused" });
      expect(listed.previews).toEqual([
        {
          ...report,
          key: result.key,
          url: result.url,
          expires: result.expires,
          artifactDigest: result.artifactDigest,
          nextAction: "review-outcome",
        },
      ]);
      expect(paths.at(-1)).toBe("/p/receipts");
      const moved = {
        ...report,
        head: Report.fields.head.make("2".repeat(40)),
      };
      corrupt = true;
      yield* Effect.flip(publish(moved));
      expect(values.get("receipts")).not.toContain(moved.head);
      corrupt = false;
      expect(yield* publish(moved)).toEqual(result);
      expect(values.get("receipts")).toContain(moved.head);
      env.STORE.put = async (key, body, options) => {
        if (key === "receipts") throw new Error("Cannot write receipt");
        return put(key, body, options);
      };
      const next = { ...report, head: Report.fields.head.make("3".repeat(40)) };
      expect(yield* Effect.flip(publish(next))).toMatchObject({
        phase: "record",
      });
      expect(values.get("receipts")).not.toContain(next.head);
      env.STORE.put = put;
      env.STORE.head = async () => {
        throw new Error("Unavailable");
      };
      expect(yield* Effect.flip(publish(moved))).toMatchObject({
        phase: "lookup",
      });
      expect(uploads).toBe(1);
      values.delete("previews/" + result.key);
      expect(yield* publish(moved)).toEqual({
        ...result,
        transfer: "uploaded",
      });
      expect(uploads).toBe(2);
      env.STORE.put = async () => {
        throw new Error("Unavailable");
      };
      values.delete("previews/" + result.key);
      expect(yield* Effect.flip(publish(moved))).toMatchObject({
        phase: "upload",
      });
      values.delete("previews/" + result.key);
      expect(yield* fetchPreviews().pipe(Effect.provide(layer))).toEqual({
        previews: [],
      });
    }),
  ));

test("preview listing sends only a read and rejects unauthorised or malformed responses", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const call = (response: Response) =>
        fetchPreviews().pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((req, url) =>
                  Effect.sync(() => {
                    expect(req.method).toBe("GET");
                    expect(url.href).toBe(
                      "https://site.example.org/p/receipts",
                    );
                    expect(req.headers["cookie"]).toBe(
                      "CF_Authorization=test.app.token",
                    );
                    expect(req.headers["x-laranja-command"]).toBeUndefined();
                    return HttpClientResponse.fromWeb(req, response);
                  }),
                ),
              ),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  LARANJA_ACCESS_JWT: "test.app.token",
                  LARANJA_ORIGIN: "https://site.example.org",
                }),
              ),
            ),
          ),
        );
      const denial = yield* Effect.flip(
        call(new Response(null, { status: 403 })),
      );
      expect(denial).toMatchObject({ phase: "access" });
      yield* Effect.flip(call(Response.json([{ key: "not-a-ticket" }])));
      yield* Effect.flip(
        call(
          Response.json([
            {
              changeId: "CH-12",
              version: 1,
              head: "a".repeat(40),
              root: "site",
              proposalDigest: "a".repeat(64),
              artifactDigest: "b".repeat(64),
              expires: 1,
              key: "c".repeat(32),
              url: "https://other.example.org/",
            },
          ]),
        ),
      );
      yield* Effect.flip(call(new Response("Sign in")));
    }),
  ));

const row = Schema.decodeSync(Receipt)({
  changeId: "CH-12",
  version: 1,
  proposalDigest: "a".repeat(64),
  root: "site",
  head: "b".repeat(40),
  key: "c".repeat(32),
  expires: 4102444800000,
  artifactDigest: sha("index.html " + sha("site") + "\n"),
});

test("import preview sends one authenticated MCP POST and only returns a matching receipt", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const endpoint = new URL("https://site.example.org/p/mcp");
      const repository = GithubRepository.make("example/public-site");
      const [preview] = previewList(
        [{ ...row, changeId: sourceId(repository, row.root) }],
        endpoint,
      ).previews;
      if (!preview) throw new Error("Missing synthetic receipt");
      const input = {
        repository: "https://github.com/Example/Public-Site",
        root: row.root,
      };
      const reply = (previews: readonly unknown[]) => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          content: [{ type: "text", text: "untrusted diagnostic" }],
          structuredContent: { previews },
        },
      });
      const success = reply([preview]);
      const run = Effect.fnUntraced(function* (
        response: Response,
        args: Parameters<typeof importPreview>[0] = input,
      ) {
        let calls = 0;
        const result = yield* importPreview(args).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                LARANJA_ORIGIN: endpoint.origin,
                LARANJA_CLIENT_ID: "test.access",
                LARANJA_CLIENT_SECRET: "synthetic",
              }),
            ),
          ),
          Effect.provideService(
            FetchHttpClient.Fetch,
            Object.assign(
              async (url: unknown, init?: RequestInit) => {
                calls++;
                expect(String(url)).toBe(endpoint.href);
                expect(init?.method).toBe("POST");
                expect(init?.redirect).toBe("error");
                const headers = new Headers(init?.headers);
                expect(headers.get("cf-access-client-id")).toBe("test.access");
                expect(headers.get("cf-access-client-secret")).toBe(
                  "synthetic",
                );
                expect(headers.get("origin")).toBeNull();
                expect(headers.get("x-laranja-command")).toBeNull();
                expect(headers.get("content-type")).toContain(
                  "application/json",
                );
                expect(await new Response(init?.body).text()).toBe(
                  JSON.stringify({
                    jsonrpc: "2.0",
                    id: 1,
                    method: "tools/call",
                    params: { name: "import_preview", arguments: args },
                  }),
                );
                return response;
              },
              { preconnect: fetch.preconnect },
            ),
          ),
          Effect.result,
        );
        expect(calls).toBe(1);
        return result;
      });

      expect(yield* run(Response.json(success))).toMatchObject({
        _tag: "Success",
        success: { previews: [preview] },
      });
      const wholeRepo = {
        ...preview,
        root: ".",
        changeId: sourceId(repository, ServiceRoot.make(".")),
      };
      expect(
        yield* run(Response.json(reply([wholeRepo])), {
          repository: "example/public-site",
        }),
      ).toMatchObject({ _tag: "Success", success: { previews: [wholeRepo] } });
      const errorReply = (code: string) => ({
        jsonrpc: "2.0",
        id: 1,
        result: {
          isError: true,
          content: [{ type: "text", text: "untrusted diagnostic" }],
          _meta: { "laranja/importFailure": code },
        },
      });
      for (const phase of ["github-rate-limit", "github-refused"] as const) {
        const diagnosed = yield* run(Response.json(errorReply(phase)));
        expect(diagnosed).toMatchObject({
          _tag: "Failure",
          failure: { phase },
        });
        if (diagnosed._tag === "Failure")
          expect(diagnosed.failure.message).not.toContain(
            "untrusted diagnostic",
          );
      }
      const diagnostic = errorReply("github-rate-limit");
      const diagnosticResult = (changes: object) => ({
        ...diagnostic,
        result: { ...diagnostic.result, ...changes },
      });
      for (const invalid of [
        reply([]),
        reply([preview, preview]),
        reply([{ ...preview, key: "d".repeat(32) }]),
        reply([{ ...preview, changeId: row.changeId }]),
        reply([{ ...preview, artifactDigest: "invalid" }]),
        reply([
          {
            ...preview,
            url: "https://elsewhere.example.org/p/" + row.key + "/",
          },
        ]),
        reply([{ ...preview, url: preview.url + "?token=untrusted" }]),
        reply([{ ...preview, root: "different-folder" }]),
        reply([{ ...preview, expires: 1 }]),
        reply([{ ...preview, nextAction: "release" }]),
        reply([{ ...preview, detail: "untrusted diagnostic" }]),
        { ...success, id: 2 },
        {
          ...success,
          error: { code: -32603, message: "untrusted diagnostic" },
        },
        { ...success, result: { ...success.result, isError: true } },
        {
          ...success,
          result: {
            isError: true,
            content: [{ type: "text", text: "source failed" }],
          },
        },
        { ...diagnostic, id: 2 },
        { ...diagnostic, id: "1" },
        { ...diagnostic, jsonrpc: "1.0" },
        { ...diagnostic, error: { code: -32603, message: "untrusted" } },
        errorReply("unknown-failure"),
        diagnosticResult({ isError: false }),
        diagnosticResult({ isError: undefined }),
        diagnosticResult({ content: undefined }),
        diagnosticResult({ content: [] }),
        diagnosticResult({ content: [{ type: "text" }] }),
        diagnosticResult({ content: [{ type: "text", text: 1 }] }),
        diagnosticResult({ content: [{ type: "image", text: "untrusted" }] }),
        diagnosticResult({
          content: [
            ...diagnostic.result.content,
            { type: "text", text: "additional diagnostic" },
          ],
        }),
        diagnosticResult({
          _meta: { ...diagnostic.result._meta, other: true },
        }),
        diagnosticResult({
          structuredContent: success.result.structuredContent,
        }),
        {
          ...success,
          result: { ...success.result, _meta: diagnostic.result._meta },
        },
      ]) {
        expect(yield* run(Response.json(invalid))).toMatchObject({
          _tag: "Failure",
          failure: { phase: "import" },
        });
      }
      expect(
        yield* run(new Response("service failure", { status: 503 })),
      ).toMatchObject({
        _tag: "Failure",
        failure: { phase: "import" },
      });
      expect(
        yield* run(Response.json(diagnostic, { status: 403 })),
      ).toMatchObject({
        _tag: "Failure",
        failure: { phase: "access" },
      });
    }),
  ));

test("checking an exact preview uses only authenticated reads and verifies the served files", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const paths: string[] = [];
      const check = (rows: unknown, html = "site") =>
        verifyPreview(row).pipe(
          Effect.provide(
            Layer.merge(
              Layer.succeed(
                HttpClient.HttpClient,
                HttpClient.make((req, url) =>
                  Effect.sync(() => {
                    expect(req.method).toBe("GET");
                    expect(url.origin).toBe("https://site.example.org");
                    expect(req.headers["cookie"]).toBe(
                      "CF_Authorization=test.app.token",
                    );
                    paths.push(url.pathname);
                    return HttpClientResponse.fromWeb(
                      req,
                      url.pathname === "/p/receipts"
                        ? Response.json(rows)
                        : url.pathname.endsWith(".css")
                          ? new Response(null, { status: 404 })
                          : new Response(html),
                    );
                  }),
                ),
              ),
              ConfigProvider.layer(
                ConfigProvider.fromUnknown({
                  LARANJA_ORIGIN: "https://site.example.org",
                  LARANJA_ACCESS_JWT: "test.app.token",
                }),
              ),
            ),
          ),
        );
      for (const patch of [
        { head: "d".repeat(40) },
        { key: "d".repeat(32) },
        { version: 2 },
        { changeId: "CH-13" },
        { proposalDigest: "d".repeat(64) },
        { root: "other" },
        { artifactDigest: "d".repeat(64) },
        { expires: 1 },
      ]) {
        paths.length = 0;
        yield* Effect.flip(check([{ ...row, ...patch }]));
        expect(paths).toEqual(["/p/receipts"]);
      }
      yield* Effect.flip(check([]));
      yield* Effect.flip(check([row, row]));
      yield* Effect.flip(check([row], "wrong"));
      paths.length = 0;
      const matched = yield* check([{ ...row, head: "e".repeat(40) }, row]);
      expect(matched).toEqual(row);
      const candidateHead = Receipt.fields.head.make("f".repeat(40));
      const encoded = yield* comparisonJson(matched, candidateHead);
      expect(
        yield* Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown))(
          encoded,
        ),
      ).toEqual({ ...row, candidateHead, nextAction: "review-outcome" });
      expect(paths).toEqual([
        "/p/receipts",
        "/p/" + row.key + "/",
        "/p/" + row.key + "/styles.css",
      ]);
    }),
  ));

test("check-preview verifies equal pinned heads before confirming the hosted ticket", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const path = "examples/change.json";
      const root = ServiceRoot.make("examples/welcome");
      const { proposal: checkedProposal, proposalDigest } =
        yield* agreement(path);
      const { head, artifactDigest, files } = yield* readPreviewCandidate(root);
      const ticket = Ticket.make({
        key: Ticket.fields.key.make("a".repeat(32)),
        artifactDigest: Ticket.fields.artifactDigest.make(artifactDigest),
        expires: Ticket.fields.expires.make(
          (yield* Clock.currentTimeMillis) + 60_000,
        ),
      });
      const receipt = {
        ...ticket,
        changeId: checkedProposal.changeId,
        version: checkedProposal.version,
        proposalDigest,
        root,
        head,
      };
      const originalCandidate = comparison.candidates[0];
      const confirmed = yield* Schema.decodeEffect(Comparison)({
        ...comparison,
        proposal: checkedProposal,
        proposalDigest,
        sequence: 2,
        review: "e".repeat(64),
        candidates: [
          {
            ...originalCandidate,
            pin: {
              ...originalCandidate.pin,
              changeId: checkedProposal.changeId,
              version: checkedProposal.version,
              proposalDigest,
              root,
              revision: head,
            },
            preview: { status: "verified", ticket, verifier: "user:verifier" },
          },
        ],
      });
      const origin = "https://site.example.org";
      const preview = "/p/" + ticket.key + "/";
      const requests: string[] = [];
      const output: unknown[] = [];
      let response: unknown = confirmed;
      let corrupt = false;
      const mock = Object.assign(
        async (url: unknown, init?: RequestInit) => {
          expect(String(url)).toStartWith(origin + "/");
          const endpoint = new URL(String(url)).pathname;
          requests.push(endpoint);
          const headers = new Headers(init?.headers);
          expect(headers.get("cookie")).toBe("CF_Authorization=test.app.token");
          if (endpoint === "/p/change") {
            expect(init?.method).toBe("POST");
            expect(headers.get("X-Laranja-Command")).toBe("1");
            expect(await new Response(init?.body).json()).toEqual({
              action: "verify",
              changeId: checkedProposal.changeId,
              candidateId: originalCandidate.pin.candidateId,
              expected: comparison.sequence,
              review: comparison.review,
              receipt,
            });
            return Response.json(response);
          }
          expect(init?.method).toBe("GET");
          if (endpoint === "/p/receipts") return Response.json([receipt]);
          const asset = files.find(
            (file) =>
              endpoint ===
              preview + (file.name === "index.html" ? "" : file.name),
          );
          expect(asset).toBeDefined();
          return new Response(
            corrupt ? "corrupted" : asset?.bytes.toString("utf8"),
          );
        },
        { preconnect: fetch.preconnect },
      );
      const logger = yield* Console.Console;
      const run = (args: readonly string[]) =>
        comparePreview(args).pipe(
          Effect.provideService(
            Console.Console,
            new Proxy(logger, {
              get(target, property, receiver): unknown {
                if (property === "log")
                  return (...args: unknown[]) => output.push(...args);
                return Reflect.get(target, property, receiver);
              },
            }),
          ),
          Effect.provideService(FetchHttpClient.Fetch, mock),
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                LARANJA_ORIGIN: origin,
                LARANJA_ACCESS_JWT: "test.app.token",
              }),
            ),
          ),
        );
      const base = [
        "check-preview",
        path,
        "--root",
        root,
        "--key",
        ticket.key,
        "--preview-head",
        head,
        "--candidate-head",
        head,
      ];
      const verify = [
        "--verify-candidate",
        originalCandidate.pin.candidateId,
        String(comparison.sequence),
        comparison.review,
      ];
      expect(
        (yield* Effect.flip(
          run([...base, "--register-generation", "0", ...verify]),
        )).phase,
      ).toBe("arguments");
      expect(
        (yield* Effect.flip(
          run([...base.slice(0, -1), "f".repeat(40), ...verify]),
        )).phase,
      ).toBe("candidate");
      expect(requests).toEqual([]);

      corrupt = true;
      expect((yield* Effect.flip(run([...base, ...verify]))).phase).toBe(
        "verify",
      );
      expect(requests).toEqual([
        "/p/receipts",
        preview,
        preview + "styles.css",
      ]);
      expect(output).toEqual([]);

      corrupt = false;
      requests.length = 0;
      yield* run([...base, ...verify, "--json"]);
      expect(requests).toEqual([
        "/p/receipts",
        preview,
        preview + "styles.css",
        "/p/change",
      ]);
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(Comparison),
      )(confirmed);
      expect(output).toEqual([encoded]);

      response = {
        ...confirmed,
        candidates: [
          {
            ...confirmed.candidates[0],
            preview: {
              status: "verified",
              ticket: { ...ticket, key: "b".repeat(32) },
              verifier: "user:verifier",
            },
          },
        ],
      };
      expect((yield* Effect.flip(run([...base, ...verify]))).phase).toBe(
        "release",
      );
      expect(output).toHaveLength(1);
    }).pipe(Effect.provide(localGit)),
  ));

test("watch, verify, register and promote the same bytes across separate authenticated clients", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const { env, values, call } = fixture();
      let corrupt = true;
      const layer = (jwt: string) =>
        Layer.merge(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({
              LARANJA_ORIGIN: "https://example.com",
              LARANJA_ACCESS_JWT: jwt,
            }),
          ),
          Layer.succeed(
            HttpClient.HttpClient,
            HttpClient.make((req, url) =>
              Effect.promise(async () => {
                const headers = new Headers(req.headers);
                if (headers.get("cookie") === "CF_Authorization=" + jwt)
                  headers.set("Cf-Access-Jwt-Assertion", jwt);
                const body =
                  req.body._tag === "Uint8Array" ? req.body.text : undefined;
                if (body)
                  headers.set(
                    "Content-Length",
                    String(Buffer.byteLength(body)),
                  );
                const response = await siteGateway.fetch(
                  new Request(url.href, {
                    headers,
                    method: req.method,
                    ...(body ? { body } : {}),
                  }),
                  env,
                );
                return HttpClientResponse.fromWeb(
                  req,
                  corrupt &&
                    url.pathname.endsWith("/styles.css") &&
                    jwt === checker
                    ? new Response("changed")
                    : response,
                );
              }),
            ),
          ),
        );
      const checker = yield* Effect.promise(() => sign("check"));
      const runner = layer(yield* Effect.promise(() => sign("")));
      const admin = layer(yield* Effect.promise(() => sign("owner")));
      const report = yield* Schema.decodeEffect(Report)({
        changeId: "CH-12",
        version: 1,
        head: "1".repeat(40),
        root: "site",
        proposalDigest: sha("proposal"),
      });
      const artifactDigest = Ticket.fields.artifactDigest.make(
        sha("index.html " + sha("site") + "\nstyles.css " + sha("css") + "\n"),
      );
      const preview = yield* executeRelease({
        action: "watch",
        report,
        artifactDigest,
        html: "c2l0ZQ==",
        css: "Y3Nz",
      }).pipe(Effect.provide(runner));
      if (!("key" in preview)) return yield* Effect.die("Missing preview");
      const expected = { ...report, key: preview.key, artifactDigest };
      const generation = State.fields.generation.make(0),
        candidateHead = Report.fields.head.make("2".repeat(40));
      const register = verifyPreview(expected, {
        generation,
        candidateHead,
      }).pipe(Effect.provide(layer(checker)));
      yield* Effect.flip(register);
      expect(
        [...values.keys()].some((path) => path.startsWith("verified/")),
      ).toBe(false);
      corrupt = false;
      const receipt = yield* register;
      if (!("evidence" in receipt))
        return yield* Effect.die("Missing evidence");
      expect(values.has("release")).toBe(false);
      const json = yield* comparisonJson(receipt, candidateHead);
      expect(json).toContain(receipt.evidence);
      const state = yield* executeRelease({
        action: "promote",
        key: preview.key,
        candidateHead,
        evidence: receipt.evidence,
        generation,
      }).pipe(Effect.provide(admin));
      expect(state).toMatchObject({
        current: artifactDigest,
        currentEvidence: receipt.evidence,
        generation: 1,
      });
      expect(
        yield* Effect.promise(async () => (await call("/styles.css")).text()),
      ).toBe("css");
      expect([...values.keys()].filter((k) => k.startsWith("assets/"))).toEqual(
        ["assets/" + artifactDigest],
      );
    }),
  ));

test("gateway reads tolerate transient 1104 but never replay a rollback", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const state = State.make({
        generation: State.fields.generation.make(0),
        current: null,
        previous: null,
      });
      const run = (
        action: "status" | "rollback" | "list",
        failures: number,
        code = 500,
        body = "error code: 1104",
      ) =>
        Effect.gen(function* () {
          let calls = 0;
          const client = HttpClient.make((req) =>
            Effect.sync(() => {
              calls++;
              const response =
                calls <= failures
                  ? new Response(body, { status: code })
                  : Response.json(action === "list" ? [] : state);
              return HttpClientResponse.fromWeb(req, response);
            }),
          );
          const request =
            action === "list"
              ? fetchPreviews().pipe(Effect.asVoid)
              : executeRelease(
                  action === "status"
                    ? { action }
                    : { action, generation: state.generation },
                ).pipe(Effect.asVoid);
          const ok = yield* request.pipe(
            Effect.provide(
              Layer.merge(
                Layer.succeed(HttpClient.HttpClient, client),
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    LARANJA_ACCESS_JWT: "test.app.token",
                    LARANJA_ORIGIN: "https://site.example.org",
                  }),
                ),
              ),
            ),
            Effect.isSuccess,
          );
          return { ok, calls };
        });
      expect(yield* run("status", 1)).toEqual({ ok: true, calls: 2 });
      expect(yield* run("list", 3)).toEqual({ ok: false, calls: 3 });
      expect(yield* run("status", 1, 403)).toEqual({ ok: false, calls: 1 });
      expect(yield* run("status", 1, 500, "other")).toEqual({
        ok: false,
        calls: 1,
      });
      expect(yield* run("rollback", 1)).toEqual({ ok: false, calls: 1 });
    }),
  ));

{
  type Has<A extends Brand.Brand<"ArchiveBucket">> = A;
  type Contract = Has<typeof Bucket.Type>;
  const worker = Buffer.from("gateway");
  const cli = Buffer.from("native");
  const manifest = Schema.decodeSync(SelfManifest)({
    image,
    head: "a".repeat(40),
    arch: "arm64",
    os: "linux",
    fingerprint: sha("build"),
    moduleDigest: sha(worker),
    cliDigest: sha(cli),
  });
  test("a bucket is a name, never a URL or object path", () => {
    expect(Schema.is(Bucket)("abc/123")).toBe(false);
    const valid: Contract = Bucket.make("abc");
    expect(Schema.is(Bucket)(valid)).toBe(true);
  });
  for (const scenario of [
    "success",
    "public",
    "custom",
    "conflict",
    "lost",
    "forbidden",
    "wrong-readback",
    "oversized",
  ] as const) {
    test("archive · " + scenario, () =>
      Effect.runPromise(
        Effect.gen(function* () {
          const writes: string[] = [];
          let chunks = 0;
          const objects = new Map<string, Uint8Array>();
          const client = HttpClient.make((request, url) =>
            Effect.sync(() => {
              expect(url.hostname).toBe("api.cloudflare.com");
              expect(request.headers["authorization"]).toBe("Bearer fake");
              const reply = (r: Response) =>
                HttpClientResponse.fromWeb(request, r);
              if (url.pathname.endsWith("/managed"))
                return reply(
                  Response.json({
                    success: true,
                    result: { enabled: scenario === "public" },
                  }),
                );
              if (url.pathname.endsWith("/custom"))
                return reply(
                  Response.json({
                    success: true,
                    result: { domains: scenario === "custom" ? [{}] : [] },
                  }),
                );
              const key = url.pathname.split("/objects/")[1] ?? "";
              expect(key).toStartWith("self/");
              if (request.method === "PUT") {
                expect(request.headers["if-none-match"]).toBe("*");
                writes.push(key);
                if (request.body._tag !== "Uint8Array") throw Error("body");
                objects.set(
                  key,
                  scenario === "wrong-readback"
                    ? Buffer.from("bad")
                    : request.body.body,
                );
                return reply(Response.json({ success: scenario !== "lost" }));
              }
              if (scenario === "forbidden")
                return reply(new Response(null, { status: 403 }));
              if (scenario === "conflict") return reply(new Response("wrong"));
              if (scenario === "oversized")
                return reply(
                  new Response(
                    new ReadableStream<Uint8Array>({
                      pull(controller) {
                        controller.enqueue(worker);
                        if (++chunks === 64) controller.close();
                      },
                    }),
                  ),
                );
              const existing = objects.get(key);
              return reply(
                existing
                  ? new Response(Buffer.from(existing))
                  : Response.json(
                      { success: false, errors: [{ code: 10007 }] },
                      { status: 404 },
                    ),
              );
            }),
          );
          const attempt = (mode: "publish" | "verify") =>
            archivePair({ manifest, worker, cli }, mode).pipe(
              Effect.provideService(HttpClient.HttpClient, client),
              Effect.provide(
                ConfigProvider.layer(
                  ConfigProvider.fromUnknown({
                    CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
                    CLOUDFLARE_API_TOKEN: "fake",
                    LARANJA_BUILD_BUCKET: "private-builds",
                  }),
                ),
              ),
            );
          const run = attempt("publish");
          if (scenario === "success") {
            expect((yield* Effect.flip(attempt("verify"))).phase).toBe(
              "archive",
            );
            expect(writes).toHaveLength(0);
            const result = yield* run;
            expect(yield* attempt("verify")).toEqual(result);
            expect(writes).toEqual([
              "self/sha256/" + manifest.moduleDigest,
              "self/sha256/" + manifest.cliDigest,
              "self/builds/" + manifest.fingerprint + ".json",
            ]);
            expect(yield* run).toEqual(result);
            expect(writes.length).toBe(3);
          } else {
            expect((yield* Effect.flip(run)).phase).toBe("archive");
            if (scenario === "oversized") expect(chunks).toBeLessThan(64);
            expect(writes.length).toBe(
              scenario === "lost" || scenario === "wrong-readback" ? 1 : 0,
            );
          }
        }),
      ),
    );
  }
}

test("teardown needs explicit absence from every provider endpoint", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const id = account.make("a".repeat(32));
      const resources = {
        domain: "domain",
        application: "app",
        token: "token",
      };
      const codes = [10007, 10006, 100114, 11021, 12135];
      const run = checkRemoved(id, "laranja-s-fixture", resources).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fake" }),
          ),
        ),
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(
            async () =>
              Response.json(
                { success: false, errors: [{ code: codes.shift() }] },
                { status: 404 },
              ),
            { preconnect: fetch.preconnect },
          ),
        ),
      );
      yield* run;
      expect(codes).toHaveLength(0);
      codes.push(10007, 10006, 100114, 11021, 999);
      expect((yield* Effect.flip(run)).phase).toBe("cleanup");
    }),
  ));

function candidateResponses(probeId = "test.access") {
  const mod = new FormData();
  mod.append("gateway.mjs", "bundled");
  return [
    Response.json({
      success: true,
      result: { enabled: false, previews_enabled: false },
    }),
    new Response(mod),
    ...Array.from({ length: 4 }, () =>
      Response.redirect("https://login.example.org/", 302),
    ),
    Response.json({
      principal: "service:" + probeId,
      read: true,
      publish: false,
    }),
    new Response("<title>Change previews · Laranja</title>"),
    new Response(null, { status: 403 }),
  ];
}

const captureCandidateErrors = (messages: unknown[][]) =>
  Effect.map(
    Console.Console,
    (current) =>
      new Proxy(current, {
        get(target, property, receiver): unknown {
          if (property === "error")
            return (...args: unknown[]) => messages.push(args);
          return Reflect.get(target, property, receiver);
        },
      }),
  );

test("the CLI observes Access redirects without following them or leaking credentials", () => {
  const responses = candidateResponses();
  const seen: (string | undefined)[] = [];
  const auth: boolean[] = [];
  const requests: string[] = [];
  return Effect.runPromise(
    checkCandidate(
      account.make("a".repeat(32)),
      "fixture",
      "https://preview.example.org",
      receipt.build.moduleDigest,
      Schema.decodeSync(Probe)({ id: "test.access", secret: "synthetic" }),
    ).pipe(
      Effect.provide(
        Layer.merge(
          cloud,
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fake" }),
          ),
        ),
      ),
      Effect.provideService(
        FetchHttpClient.Fetch,
        Object.assign(
          async (_url: unknown, init?: RequestInit) => {
            seen.push(init?.redirect);
            requests.push(
              new URL(String(_url)).hostname +
                " " +
                String(new Headers(init?.headers).has("Authorization")),
            );
            auth.push(
              new Headers(init?.headers).has("CF-Access-Client-Secret"),
            );
            return responses.shift() ?? new Response(null, { status: 500 });
          },
          { preconnect: fetch.preconnect },
        ),
      ),
      Effect.tap(() =>
        Effect.sync(() => {
          expect(seen).toEqual(Array<string>(9).fill("manual"));
          expect(requests).toEqual([
            ...Array<string>(2).fill("api.cloudflare.com true"),
            ...Array<string>(7).fill("preview.example.org false"),
          ]);
          expect(auth).toEqual([
            false,
            false,
            false,
            false,
            false,
            false,
            true,
            true,
            true,
          ]);
        }),
      ),
    ),
  );
});

const candidateCheckpoints = {
  "provider-subdomain": { method: "GET", path: "/subdomain" },
  "anonymous-root": { method: "GET", path: "/" },
  "anonymous-dashboard": { method: "GET", path: "/p/" },
  "authenticated-release-denial": { method: "POST", path: "/_release" },
};

for (const [name, firstFailure, firstFailures, laterFailure, statusReads] of [
  [
    "stays quiet after a recovered retry",
    "provider-subdomain",
    1,
    undefined,
    1,
  ],
  ["waits for new hostname propagation", "anonymous-root", 6, undefined, 1],
  [
    "reports a terminal anonymous dashboard failure",
    "anonymous-dashboard",
    1,
    "anonymous-dashboard",
    0,
  ],
  [
    "reports a terminal release denial check",
    "authenticated-release-denial",
    1,
    "authenticated-release-denial",
    "failures",
  ],
  [
    "reports the final checkpoint when the failure moves",
    "authenticated-release-denial",
    1,
    "provider-subdomain",
    1,
  ],
] as const) {
  test("candidate verification " + name, () =>
    Effect.runPromise(
      Effect.gen(function* () {
        const messages: unknown[][] = [];
        const logger = yield* captureCandidateErrors(messages);
        const probeId = "private-probe.access";
        let responses = candidateResponses(probeId);
        let index = 0;
        let failures = 0;
        let posts = 0;
        const run = checkCandidate(
          account.make("a".repeat(32)),
          "private-worker",
          "https://private-preview.example.org",
          receipt.build.moduleDigest,
          yield* Schema.decodeEffect(Probe)({
            id: probeId,
            secret: "private-probe-secret",
          }),
        ).pipe(
          Effect.provide(
            ConfigProvider.layer(
              ConfigProvider.fromUnknown({
                CLOUDFLARE_API_TOKEN: "private-provider-token",
              }),
            ),
          ),
          Effect.provideService(Console.Console, logger),
          Effect.provideService(
            FetchHttpClient.Fetch,
            Object.assign(
              async (input: unknown, init?: RequestInit) => {
                const { pathname } = new URL(String(input));
                const method = init?.method;
                if (method === "POST") {
                  posts++;
                  expect(pathname).toBe("/_release");
                  expect(await new Response(init?.body).text()).toBe(
                    '{"action":"status"}',
                  );
                } else expect(method).toBe("GET");

                const checkpoint =
                  failures < firstFailures ? firstFailure : laterFailure;
                const target = checkpoint && candidateCheckpoints[checkpoint];
                if (
                  target &&
                  method === target.method &&
                  pathname.endsWith(target.path)
                ) {
                  failures++;
                  index = 0;
                  responses = candidateResponses(probeId);
                  return new Response("private response details", {
                    status: 500,
                    headers: {
                      Location: "https://private-login.example.org",
                    },
                  });
                }
                const response = responses.at(index++);
                if (!response) throw Error("unexpected candidate request");
                return response;
              },
              { preconnect: fetch.preconnect },
            ),
          ),
          Effect.result,
          Effect.forkChild,
        );
        const check = yield* run;
        yield* TestClock.adjust("7999 millis");
        expect(failures).toBe(1);
        expect(messages).toEqual([]);
        yield* TestClock.adjust("89 seconds");
        const outcome = yield* Fiber.join(check);
        if (laterFailure) {
          expect(failures).toBe(13);
          expect(outcome).toMatchObject({
            _tag: "Failure",
            failure: { phase: "verify" },
          });
          expect(messages).toEqual([
            ["Candidate verification failed at " + laterFailure + "."],
          ]);
        } else {
          expect(failures).toBe(firstFailures);
          expect(outcome._tag).toBe("Success");
          expect(messages).toEqual([]);
        }
        expect(posts).toBe(statusReads === "failures" ? failures : statusReads);
      }).pipe(Effect.provide(TestClock.layer())),
    ),
  );
}

test("candidate verification interrupts slow probes at the overall deadline", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const messages: unknown[][] = [];
      const logger = yield* captureCandidateErrors(messages);
      let interrupted = 0;
      const check = yield* withCandidateCheck(
        Effect.gen(function* () {
          const checkpoint = yield* CandidateCheckpoint;
          yield* checkpoint("anonymous-root");
          return yield* Effect.never.pipe(
            Effect.onInterrupt(() =>
              Effect.sync(() => {
                interrupted++;
              }),
            ),
          );
        }),
      ).pipe(
        Effect.provideService(Console.Console, logger),
        Effect.flip,
        Effect.forkChild,
      );
      yield* TestClock.adjust("119999 millis");
      expect(messages).toEqual([]);
      expect(interrupted).toBe(3);
      yield* TestClock.adjust("1 millis");
      expect((yield* Fiber.join(check)).phase).toBe("verify");
      expect(interrupted).toBe(4);
      expect(messages).toEqual([
        ["Candidate verification failed at anonymous-root."],
      ]);
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("partial provisioning checks untracked resource names even on a later page", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const page = (names: string[], number: number, total: number) =>
        Response.json({
          success: true,
          result_info: {
            page: number,
            count: names.length,
            total_count: total,
          },
          result: names.map((name) => ({ name })),
        });
      const responses = [
        page([], 1, 0),
        page([], 1, 0),
        page(["other"], 1, 2),
        page(["laranja-s-fixture"], 2, 2),
      ];
      let calls = 0;
      const run = checkRemoved(
        account.make("a".repeat(32)),
        "laranja-s-fixture",
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fake" }),
          ),
        ),
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(
            async () => {
              calls++;
              return responses.shift() ?? new Response(null, { status: 500 });
            },
            { preconnect: fetch.preconnect },
          ),
        ),
      );
      expect((yield* Effect.flip(run)).phase).toBe("cleanup");
      expect(calls).toBe(4);
      responses.push(
        Response.json({
          success: true,
          result_info: { page: 1, count: 1, total_count: 1 },
          result: [{ service: "laranja-s-fixture" }],
        }),
      );
      expect((yield* Effect.flip(run)).phase).toBe("cleanup");
      expect(calls).toBe(5);
    }),
  ));

test("an anonymous successful response stops verification immediately", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const messages: unknown[][] = [];
      const logger = yield* captureCandidateErrors(messages);
      const mod = new FormData();
      mod.append("gateway.mjs", "bundled");
      const responses = [
        Response.json({
          success: true,
          result: { enabled: false, previews_enabled: false },
        }),
        new Response(mod),
        new Response("public"),
      ];
      let attempts = 0;
      const run = checkCandidate(
        account.make("a".repeat(32)),
        "fixture",
        "https://preview.example.org",
        receipt.build.moduleDigest,
        yield* Schema.decodeEffect(Probe)({
          id: "test.access",
          secret: "synthetic",
        }),
      ).pipe(
        Effect.provideService(Console.Console, logger),
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fake" }),
          ),
        ),
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(
            async () => {
              attempts++;
              return responses.shift() ?? new Response(null, { status: 500 });
            },
            { preconnect: fetch.preconnect },
          ),
        ),
      );
      expect((yield* Effect.flip(run)).phase).toBe("privacy");
      expect(attempts).toBe(3);
      expect(messages).toEqual([
        ["Candidate verification failed at anonymous-root."],
      ]);
    }),
  ));
test("a clean inventory and confirmed Worker and bucket absence clear a partial apply", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const page = (result: unknown[]) =>
        Response.json({
          success: true,
          result_info: {
            page: 1,
            per_page: 50,
            count: result.length,
            total_count: result.length,
          },
          result,
        });
      const responses = [
        page([{ service: "other" }]),
        page([{ name: "other" }]),
        page([]),
        ...[10007, 10006].map((code) =>
          Response.json(
            { success: false, errors: [{ code }] },
            { status: 404 },
          ),
        ),
      ];
      yield* checkRemoved(
        account.make("a".repeat(32)),
        "laranja-s-fixture",
        undefined,
      ).pipe(
        Effect.provide(
          ConfigProvider.layer(
            ConfigProvider.fromUnknown({ CLOUDFLARE_API_TOKEN: "fake" }),
          ),
        ),
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(
            async () =>
              responses.shift() ?? new Response(null, { status: 500 }),
            { preconnect: fetch.preconnect },
          ),
        ),
      );
      expect(responses).toHaveLength(0);
    }),
  ));

const coordinatedBindings = [
  {
    name: "ENVIRONMENTS",
    type: "durable_object_namespace",
    class_name: "TrustedHost",
    script_name: "coordinator",
  },
  {
    name: "ENVIRONMENT_SCOPE",
    type: "plain_text",
    text: "studio/welcome/production",
  },
];

test("coordinated gateway preflight binds approval, origin and scope and isolates Access and provider credentials", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const digest = approval.make(sha("operator-approved plan"));
      const command = {
        kind: "gateway",
        approval: digest,
        origin: gatewayOrigin,
        scope: "studio/welcome/production",
      };
      const worker = "b".repeat(32);
      const config = {
        CLOUDFLARE_ACCOUNT_ID: "a".repeat(32),
        CLOUDFLARE_API_TOKEN: "fixture",
        LARANJA_WORKER_ID: worker,
        LARANJA_ORIGIN: gatewayOrigin,
      };
      const raw = {
        id: previousVersion,
        usage_model: "standard",
        main_module: "gateway.mjs",
        compatibility_date: "2026-01-01",
        compatibility_flags: ["nodejs_compat"],
        modules: [],
        bindings: [
          { name: "ACCESS_POLICY", type: "secret_text" },
          { name: "STORE", type: "r2_bucket", bucket_name: "private-store" },
        ],
      };
      const installed = yield* Schema.decodeUnknownEffect(GatewayBundle)({
        ...raw,
        bindings: [...raw.bindings, ...coordinatedBindings],
      });
      const legacy = yield* Schema.decodeUnknownEffect(GatewayBundle)(raw);
      const accessRequests: string[] = [];
      const accessHeaders: (string | null)[][] = [];
      const providerRequests: string[] = [];
      let reply: () => Response = () => Response.json(command);
      const mock = Object.assign(
        async (input: unknown, init?: RequestInit) => {
          const url = new URL(String(input));
          const headers = new Headers(init?.headers);
          if (url.host === "api.cloudflare.com") {
            expect(headers.get("authorization")).toBe("Bearer fixture");
            expect(headers.has("cookie")).toBe(false);
            expect(headers.has("cf-access-client-id")).toBe(false);
            expect(headers.has("cf-access-client-secret")).toBe(false);
            expect(init?.method).toBe("GET");
            providerRequests.push(url.pathname);
            const result = url.pathname.endsWith("/deployments")
              ? {
                  deployments: [
                    {
                      id: servingVersion,
                      versions: [
                        { version_id: previousVersion, percentage: 100 },
                      ],
                    },
                  ],
                }
              : {
                  id: worker,
                  name: "laranja-test",
                  subdomain: { enabled: false, previews_enabled: false },
                };
            return Response.json({ success: true, result });
          }
          expect(url.href).toBe(gatewayOrigin + "/p/platform");
          expect(init?.method).toBe("POST");
          expect(init?.redirect).toBe("error");
          accessHeaders.push(
            ["cookie", "cf-access-client-id", "cf-access-client-secret"].map(
              (name) => headers.get(name),
            ),
          );
          expect(headers.has("authorization")).toBe(false);
          expect(headers.get("X-Laranja-Command")).toBe("1");
          accessRequests.push(await new Response(init?.body).text());
          return reply();
        },
        { preconnect: fetch.preconnect },
      );
      const session = (extra: Record<string, string>) =>
        ConfigProvider.layer(
          ConfigProvider.fromUnknown({ ...config, ...extra }),
        );
      const check = gatewayPreflight(installed, digest).pipe(
        Effect.provideService(FetchHttpClient.Fetch, mock),
      );
      yield* gatewayPreflight(legacy, digest).pipe(Effect.provide(session({})));
      const machine = {
        LARANJA_CLIENT_ID: "machine.access",
        LARANJA_CLIENT_SECRET: "fixture",
      };
      for (const creds of [{}, { ...machine, LARANJA_ACCESS_JWT: owner }]) {
        expect(
          (yield* Effect.flip(check.pipe(Effect.provide(session(creds)))))
            .phase,
        ).toBe("update");
      }
      expect(accessRequests).toHaveLength(0);
      const human = session({ LARANJA_ACCESS_JWT: owner });
      const agent = session(machine);
      for (const operator of [human, agent])
        yield* selfUpdate(["status-self"]).pipe(
          Effect.provide(operator),
          Effect.provideService(FetchHttpClient.Fetch, mock),
        );
      expect(providerRequests).toHaveLength(4);
      yield* check.pipe(Effect.provide(human));
      const verify = check.pipe(Effect.provide(agent));
      yield* verify;
      expect(accessHeaders).toEqual([
        ["CF_Authorization=" + owner, null, null],
        [null, "machine.access", "fixture"],
      ]);
      const rejected = [
        () => new Response(null, { status: 403 }),
        () => new Response(null, { status: 409 }),
        () => Response.json({ ...command, approval: sha("other plan") }),
        () =>
          Response.json({
            ...command,
            origin: "https://different.example.org",
          }),
        () => Response.json({ ...command, scope: "studio/other/production" }),
        () => Response.json({ kind: "gateway", approval: digest }),
        () => Response.json({ ...command, unexpected: true }),
      ];
      for (const bad of rejected) {
        reply = bad;
        expect((yield* Effect.flip(verify)).phase).toBe("update");
      }
      const encoded = yield* Schema.encodeEffect(
        Schema.fromJsonString(Schema.Unknown),
      )(command);
      expect(accessRequests).toEqual(
        Array<string>(rejected.length + 2).fill(encoded),
      );
    }),
  ));

test("offline rollback resolves a lost deployment response once and rejects replay", () => {
  const root = mkdtempSync(join(tmpdir(), "laranja-recovery-"));
  const accountId = "a".repeat(32),
    worker = "b".repeat(32);
  const id = "11111111-1111-4111-8111-111111111111",
    old = "22222222-2222-4222-8222-222222222222",
    next = "33333333-3333-4333-8333-333333333333",
    active = "44444444-4444-4444-8444-444444444444";
  const previous = { id, versions: [{ version_id: old, percentage: 100 }] };
  const name = "laranja-test",
    bucket = "private-store",
    head = "d".repeat(40),
    fingerprint = sha("inputs"),
    digest = sha("worker");
  const plan = {
    account: accountId,
    worker,
    name,
    bucket,
    previous,
    recoveryDigest: sha("abc"),
    next,
    manifest: {
      image,
      head,
      arch: "arm64",
      os: "linux",
      fingerprint,
      moduleDigest: digest,
      cliDigest: sha("cli"),
    },
    lease: {
      account: accountId,
      head,
      fingerprint,
      digest,
      branch: "main",
      phase: "ready",
      nonce: "e".repeat(32),
      zone: "example.org",
      expires: 1,
      resources: { domain: "domain", token: "token", application: "app" },
    },
  };
  const bytes = JSON.stringify(plan),
    pin = sha(bytes);
  writeFileSync(join(root, pin + ".json"), bytes);
  const promoted = {
    id: active,
    versions: [{ version_id: next, percentage: 100 }],
    annotations: { "workers/message": "Laranja promote " + pin },
  };
  const reversed = {
    ...previous,
    id: old,
    annotations: { "workers/message": "Laranja rollback " + pin },
  };
  const version = {
    id: old,
    usage_model: "standard",
    main_module: "gateway.mjs",
    compatibility_date: "2026-01-01",
    compatibility_flags: ["nodejs_compat"],
    modules: [
      {
        name: "gateway.mjs",
        content_type: "application/javascript+module",
        content_base64: "YWJj",
      },
    ],
    bindings: [
      ...coordinatedBindings,
      { name: "ACCESS_POLICY", type: "secret_text" },
      { name: "STORE", type: "r2_bucket", bucket_name: bucket },
    ],
  };
  let drift: unknown = version;
  let posts = 0;
  const requests: string[] = [];
  const mock = Object.assign(
    async (url: unknown, init?: RequestInit) => {
      const route = new URL(String(url));
      expect(route.host).toBe("api.cloudflare.com");
      if (init?.method === "POST") {
        posts++;
        requests.push(route.pathname, await new Response(init.body).text());
        return new Response(null, { status: 503 });
      }
      const result = route.pathname.endsWith("/deployments")
        ? { deployments: posts ? [reversed, promoted] : [promoted, previous] }
        : route.pathname.endsWith(old)
          ? drift
          : route.pathname.endsWith(next)
            ? {
                ...version,
                id: next,
                modules: version.modules.map((entry) => ({
                  ...entry,
                  content_base64: Buffer.from("worker").toString("base64"),
                })),
              }
            : {
                id: worker,
                name,
                subdomain: { enabled: false, previews_enabled: false },
              };
      return Response.json({ success: true, result });
    },
    { preconnect: fetch.preconnect },
  );
  const run = selfUpdate(["rollback-self", root, pin, active]).pipe(
    Effect.provide(
      ConfigProvider.layer(
        ConfigProvider.fromUnknown({
          CLOUDFLARE_ACCOUNT_ID: accountId,
          CLOUDFLARE_API_TOKEN: "fake",
          LARANJA_WORKER_ID: worker,
        }),
      ),
    ),
    Effect.provideService(FetchHttpClient.Fetch, mock),
  );
  return Effect.runPromise(
    Effect.gen(function* () {
      for (const changed of [
        { ...version, limits: { cpu_ms: 1 } },
        { ...version, bindings: [] },
        {
          ...version,
          modules: version.modules.map((m) => ({
            ...m,
            content_base64: "ZGVm",
          })),
        },
      ]) {
        drift = changed;
        expect((yield* Effect.flip(run)).phase).toBe("update");
        expect(posts).toBe(0);
      }
      drift = version;
      expect(yield* run).toContain("rolled-back");
      expect((yield* Effect.flip(run)).phase).toBe("update");
      expect(posts).toBe(1);
      expect(requests).toEqual([
        "/client/v4/accounts/" +
          accountId +
          "/workers/scripts/" +
          name +
          "/deployments",
        yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
          strategy: "percentage",
          versions: previous.versions,
          annotations: reversed.annotations,
        }),
      ]);
    }).pipe(
      Effect.ensuring(Effect.sync(() => rmSync(root, { recursive: true }))),
    ),
  );
});

test("production measurement binds both files to the same generation even when a rollback reuses bytes", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const origin = Origin.make("https://site.example.org");
      const html = new TextEncoder().encode("first");
      const css = new TextEncoder().encode("body {}");
      const measure = (page: string, style: string, status = 200, body = css) =>
        Effect.gen(function* () {
          yield* TestClock.setTime(100_000);
          const probe = yield* inspectProduction(
            origin,
            Generation.make(1),
            bundleDigest(html, status === 404 ? null : css),
          ).pipe(
            Effect.provideService(
              FetchHttpClient.Fetch,
              Object.assign(
                (url: unknown, init?: RequestInit) => {
                  expect(init?.redirect).toBe("error");
                  expect(init?.credentials).toBe("omit");
                  expect(new Headers(init?.headers).get("cookie")).toBeNull();
                  const isPage = String(url) === origin + "/";
                  const generation = isPage ? page : style;
                  return Promise.resolve(
                    new Response(isPage ? html : body, {
                      status: isPage ? 200 : status,
                      headers: generation
                        ? { "X-Laranja-Generation": generation }
                        : {},
                    }),
                  );
                },
                { preconnect: fetch.preconnect },
              ),
            ),
            Effect.forkChild,
          );
          yield* TestClock.adjust("30 seconds");
          return yield* Fiber.join(probe);
        });
      for (const status of [200, 404])
        expect(yield* measure("1", "1", status)).toMatchObject({
          observedAt: 105_000,
          healthy: true,
        });
      for (const inconclusive of [
        measure("2", "1"),
        measure("1", "2"),
        measure("", "1"),
        measure("1", ""),
        measure("1", "2", 404),
        measure("1", "1", 302),
        measure("1", "1", 503),
        measure("1", "1", 200, new Uint8Array(2 * 1024 * 1024)),
      ])
        expect((yield* Effect.flip(inconclusive)).phase).toBe("release");
    }).pipe(Effect.provide(TestClock.layer())),
  ));

test("project measurement reports a hung site as unreachable before the transport limit", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(100_000);
      const origin = Origin.make("https://site.example.org");
      const view = ObservationView.make({
        origin,
        current: bundleDigest(new TextEncoder().encode("page"), null),
        generation: Generation.make(1),
        target: ObservationView.fields.target.make(hash("scope")),
        canReport: true,
        reason: "missing",
        status: "unknown",
        nextAction: "probe",
        incidents: [],
      });
      const probe = yield* measureSite(view).pipe(
        Effect.provideService(
          FetchHttpClient.Fetch,
          Object.assign(() => new Promise<Response>(() => {}), {
            preconnect: fetch.preconnect,
          }),
        ),
        Effect.provideService(
          ConfigProvider.ConfigProvider,
          ConfigProvider.fromUnknown({
            LARANJA_ACCESS_JWT: "a.b.c",
            LARANJA_ORIGIN: origin,
          }),
        ),
        Effect.forkChild,
      );
      yield* TestClock.adjust("30 seconds");
      expect((yield* Fiber.join(probe)).result.kind).toBe("unreachable");
    }).pipe(Effect.provide(TestClock.layer())),
  ));
