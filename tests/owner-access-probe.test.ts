import { afterAll, beforeAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import process from "node:process";

import { Effect, Option, Redacted } from "effect";
import { TestClock } from "effect/testing";

import { sha } from "../src/hosts/build.ts";
import {
  exitCodes,
  parseTarget,
  run,
  TargetFingerprint,
  type Fetch,
  type ProbeInit,
  type Secrets,
  type Verdict,
} from "../tools/owner-access-probe.ts";

const origin = "https://laranja.example.test";
const issuer = "https://example-team.cloudflareaccess.com";
const owner = "user:example-owner";
const version = "11111111-1111-1111-1111-111111111111";
const otherVersion = "22222222-2222-2222-2222-222222222222";
const clientId = "synthetic-client-id.access";
const clientSecret = "synthetic-client-secret";
const moduleSource = "export default {};";
const login = `${issuer}/cdn-cgi/access/login/laranja.example.test?kid=synthetic`;

const moduleEntry = {
  name: "gateway.mjs",
  content_base64: Buffer.from(moduleSource).toString("base64"),
};
const goodBundle = {
  id: version,
  main_module: "gateway.mjs",
  modules: [moduleEntry],
  annotations: { ignored: true },
};

let directory = "";
let bundlePath = "";
let ownerPath = "";
let fixtureCount = 0;

const ownerObservation = (
  overrides: Readonly<Record<string, unknown>> = {},
) => ({
  origin,
  servedVersion: version,
  observedAt: Date.now(),
  kind: "identity",
  principal: owner,
  read: true,
  ...overrides,
});

const saveFixture = async (value: unknown) => {
  const path = join(directory, `fixture-${fixtureCount++}.json`);
  await Bun.write(path, JSON.stringify(value));
  return path;
};

beforeAll(async () => {
  directory = await mkdtemp(join(tmpdir(), "owner-access-probe-"));
  bundlePath = await saveFixture(goodBundle);
  ownerPath = await saveFixture(ownerObservation());
});
afterAll(() => rm(directory, { recursive: true, force: true }));

const some = (value: string) => Option.some(Redacted.make(value));
const secrets: Secrets = {
  clientId: some(clientId),
  clientSecret: some(clientSecret),
};

const config = (overrides: Readonly<Record<string, string>> = {}) =>
  Object.entries({
    origin,
    issuer,
    owner,
    version,
    digest: sha(moduleSource),
    bundle: bundlePath,
    "owner-observation": ownerPath,
    ...overrides,
  }).map(([key, value]) => `--${key}=${value}`);

type Route = "root" | "challenge" | "version";
type Reply = () => Response | Promise<Response>;

const redirect = (location: string, status = 302) =>
  new Response(null, { status, headers: { location } });
const identity = (principal: string, read: boolean) =>
  Response.json({ principal, read, publish: false });

const healthy: Readonly<Record<Route, Reply>> = {
  root: () => new Response("synthetic page"),
  challenge: () => redirect(login),
  version: () => Response.json({ version }),
};

const routeOf = (url: string): Route => {
  if (url === `${origin}/`) return "root";
  if (url === `${origin}/p/gateway-version`) return "version";
  if (url === `${origin}/p/identity`) return "challenge";
  throw new Error("unexpected synthetic target");
};

const transport = (overrides: Partial<Record<Route, Reply>> = {}) => {
  const replies = { ...healthy, ...overrides };
  const calls: { route: Route; url: string; init: ProbeInit }[] = [];
  const fetcher: Fetch = async (url, init) => {
    const route = routeOf(url);
    calls.push({ route, url, init });
    return replies[route]();
  };
  return { calls, fetcher };
};

const execute = async (
  options: {
    readonly replies?: Partial<Record<Route, Reply>>;
    readonly secrets?: Partial<Secrets>;
    readonly config?: Readonly<Record<string, string>>;
  } = {},
) => {
  const { calls, fetcher } = transport(options.replies);
  const target = await Effect.runPromise(parseTarget(config(options.config)));
  const report = await Effect.runPromise(
    run(target, { ...secrets, ...options.secrets }, fetcher),
  );
  return { calls, report };
};

test("passes with exact targets, fixed controls and separated credentials", async () => {
  const { calls, report } = await execute();

  expect(report.outcome).toBe("passed");
  expect(report.ownerAfter).toBeNull();
  expect(report.targetFingerprint).toBe(
    TargetFingerprint.make(
      sha([origin, issuer, owner, version, sha(moduleSource)].join("\n")),
    ),
  );
  expect(exitCodes[report.outcome]).toBe(0);
  expect(Object.values(report.checks).map((c) => c.verdict)).toEqual(
    Array.from({ length: 5 }, () => "pass"),
  );
  expect(calls.map((call) => call.route).toSorted()).toEqual([
    "challenge",
    "root",
    "version",
  ]);
  for (const { route, init } of calls) {
    expect(init).toMatchObject({
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
      tls: { rejectUnauthorized: true },
    });
    const { "cache-control": cacheControl, ...credentials } = init.headers;
    expect(cacheControl).toBe("no-cache");
    const expected: Record<Route, Record<string, string>> = {
      root: {},
      challenge: {},
      version: {
        "cf-access-client-id": clientId,
        "cf-access-client-secret": clientSecret,
      },
    };
    expect(credentials).toEqual(expected[route]);
  }
});

test("reports where owner sign-in was refused while HTTP is healthy", async () => {
  const accessDenied = { kind: "access-denied", issuer };
  const gatewayDenied = { kind: "gateway-denied", status: 403 };
  const cases = [
    [accessDenied, "fail", "access-denied", null],
    [gatewayDenied, "fail", "gateway-denied", 403],
    [
      { ...accessDenied, issuer: "https://other.cloudflareaccess.com" },
      "unknown",
      "owner-observation-target-mismatch",
      null,
    ],
    [
      { ...gatewayDenied, status: 503 },
      "unknown",
      "owner-observation-unusable",
      null,
    ],
  ] as const;
  for (const [evidence, verdict, reason, status] of cases) {
    const { report } = await execute({
      config: {
        "owner-observation": await saveFixture({
          origin,
          observedAt: Date.now(),
          ...evidence,
        }),
      },
    });
    expect(report.checks.publicHttp.verdict).toBe("pass");
    expect(report.checks.servedVersion.verdict).toBe("pass");
    expect(report.checks.moduleDigest.verdict).toBe("pass");
    expect(report.checks.ownerSignIn).toMatchObject({
      verdict,
      reason,
      status,
      method: "manual-browser",
    });
    expect(exitCodes[report.outcome]).toBe(verdict === "fail" ? 1 : 2);
  }
});

test("counts only fresh evidence for the exact target and the configured owner with read access", async () => {
  const cases: ReadonlyArray<readonly [unknown, Verdict["verdict"], string]> = [
    [
      ownerObservation({ principal: "service:verifier.access" }),
      "fail",
      "identity-mismatch",
    ],
    [
      ownerObservation({ principal: "user:other-person" }),
      "fail",
      "identity-mismatch",
    ],
    [ownerObservation({ read: false }), "fail", "gateway-read-denied"],
    [
      ownerObservation({ origin: "https://other.example.test" }),
      "unknown",
      "owner-observation-target-mismatch",
    ],
    [
      ownerObservation({ servedVersion: otherVersion }),
      "unknown",
      "owner-observation-version-mismatch",
    ],
    [
      ownerObservation({ servedVersion: undefined }),
      "unknown",
      "owner-observation-version-unconfirmed",
    ],
    [
      ownerObservation({ servedVersion: undefined, version }),
      "unknown",
      "owner-observation-unusable",
    ],
    [
      ownerObservation({ servedVersion: "invalid" }),
      "unknown",
      "owner-observation-unusable",
    ],
    [
      ownerObservation({ observedAt: Date.now() - 301_000 }),
      "unknown",
      "owner-observation-outside-window",
    ],
    [
      ownerObservation({ observedAt: Date.now() + 10_000 }),
      "unknown",
      "owner-observation-outside-window",
    ],
    [
      { kind: "identity", principal: owner },
      "unknown",
      "owner-observation-unusable",
    ],
    [
      ownerObservation({ cookie: "synthetic-secret" }),
      "unknown",
      "owner-observation-unusable",
    ],
    [
      ownerObservation({ unexpected: "x".repeat(1_025) }),
      "unknown",
      "owner-observation-unusable",
    ],
  ];
  for (const [evidence, verdict, reason] of cases) {
    const { report } = await execute({
      config: { "owner-observation": await saveFixture(evidence) },
    });
    expect(report.checks.ownerSignIn).toMatchObject({ verdict, reason });
    expect(report.checks.publicHttp.verdict).toBe("pass");
    expect(report.checks.servedVersion.verdict).toBe("pass");
    expect(report.outcome).not.toBe("passed");
  }
});

test("a service-based version check cannot substitute for a fresh owner observation", async () => {
  const { fetcher } = transport();
  const args = config().filter(
    (arg) => !arg.startsWith("--owner-observation="),
  );
  const target = await Effect.runPromise(parseTarget(args));
  const report = await Effect.runPromise(run(target, secrets, fetcher));
  expect(report.checks.servedVersion.verdict).toBe("pass");
  expect(report.checks.ownerSignIn).toMatchObject({
    verdict: "unknown",
    reason: "owner-observation-missing",
  });
  expect(report.outcome).toBe("unknown");
  expect(exitCodes[report.outcome]).toBe(2);
});

test("requires a fresh owner observation after the recovery checkpoint when supplied", async () => {
  const observedAt = 1_798_286_400_000;
  const observation = await saveFixture(ownerObservation({ observedAt }));
  const { fetcher } = transport();
  await Effect.runPromise(
    Effect.gen(function* () {
      yield* TestClock.setTime(observedAt + 1_000);
      for (const ownerAfter of [observedAt + 1, observedAt, observedAt - 1]) {
        const target = yield* parseTarget(
          config({
            "owner-observation": observation,
            "owner-after": String(ownerAfter),
          }),
        );
        const report = yield* run(target, secrets, fetcher);
        expect(report.checks.servedVersion.verdict).toBe("pass");
        expect<number | null>(report.ownerAfter).toBe(ownerAfter);
        if (ownerAfter >= observedAt) {
          expect(report.outcome).toBe("unknown");
          expect(report.checks.ownerSignIn).toMatchObject({
            verdict: "unknown",
            reason: "owner-observation-outside-window",
          });
        } else {
          expect(report.outcome).toBe("passed");
          expect(report.checks.ownerSignIn.verdict).toBe("pass");
        }
      }
    }).pipe(Effect.provide(TestClock.layer())),
  );
});

test("does not send incomplete or malformed service credentials", async () => {
  const cases = [
    [{ clientId: Option.none() }, "credentials-missing"],
    [{ clientSecret: Option.none() }, "credentials-missing"],
    [{ clientId: some("unscoped-client") }, "credentials-malformed"],
    [{ clientSecret: some("bad\r\nvalue") }, "credentials-malformed"],
  ] as const;
  for (const [override, reason] of cases) {
    const { calls, report } = await execute({ secrets: override });
    expect(report.checks.servedVersion).toMatchObject({
      verdict: "unknown",
      reason,
    });
    expect(report.checks.moduleDigest.reason).toBe(
      "served-version-unconfirmed",
    );
    expect(report.checks.ownerSignIn.verdict).toBe("pass");
    expect(calls.some((call) => call.route === "version")).toBe(false);
  }
});

test("accepts only a refusal or the exact issuer login as a challenge", async () => {
  const cases: ReadonlyArray<readonly [Reply, Verdict["verdict"]]> = [
    [() => new Response(null, { status: 401 }), "pass"],
    [() => new Response(null, { status: 403 }), "pass"],
    ...([301, 302, 303, 307, 308] as const).map(
      (status) =>
        [
          () => redirect(`${issuer}/cdn-cgi/access/login`, status),
          "pass",
        ] as const,
    ),
    [() => redirect(login, 304), "unknown"],
    [() => redirect(login, 300), "unknown"],
    [() => identity(owner, true), "fail"],
    [() => new Response(null, { status: 404 }), "unknown"],
    [() => new Response(null, { status: 302 }), "unknown"],
    [() => redirect("/cdn-cgi/access/login"), "unknown"],
    [() => redirect(`${issuer}/elsewhere`), "unknown"],
    [
      () => redirect(`${issuer}/cdn-cgi/access/login/other.example.test`),
      "unknown",
    ],
    [() => redirect(login.replace("https:", "http:")), "unknown"],
    [
      () =>
        redirect(
          "https://other-team.cloudflareaccess.com/cdn-cgi/access/login",
        ),
      "unknown",
    ],
    [() => redirect(`${issuer}.example.test/cdn-cgi/access/login`), "unknown"],
  ];
  for (const [reply, verdict] of cases) {
    const { calls, report } = await execute({ replies: { challenge: reply } });
    expect(report.checks.protectedRoute.verdict).toBe(verdict);
    expect(calls).toHaveLength(3);
  }
});

test("keeps public HTTP failure separate from owner sign-in", async () => {
  const failed = await execute({
    replies: { root: () => new Response(null, { status: 503 }) },
  });
  expect(failed.report.checks.publicHttp).toEqual({
    verdict: "fail",
    reason: "unhealthy-status",
    status: 503,
  });
  expect(failed.report.checks.ownerSignIn.verdict).toBe("pass");

  const redirected = await execute({
    replies: { root: () => redirect(login) },
  });
  expect(redirected.report.checks.publicHttp.verdict).toBe("unknown");
});

test("requires the expected served version before judging the digest", async () => {
  const cases: ReadonlyArray<readonly [Reply, string, string]> = [
    [
      () => Response.json({ version: otherVersion }),
      "fail",
      "version-mismatch",
    ],
    [
      () => Response.json({ version, digest: sha(moduleSource) }),
      "unknown",
      "unreadable-response",
    ],
    [() => new Response(" ".repeat(257)), "unknown", "unreadable-response"],
    [() => redirect(login), "unknown", "credentials-refused"],
    [
      () => redirect("https://other.example.test/"),
      "unknown",
      "unexpected-response",
    ],
    [
      () => new Response(null, { status: 404 }),
      "unknown",
      "unexpected-response",
    ],
  ];
  for (const [reply, verdict, reason] of cases) {
    const { report } = await execute({ replies: { version: reply } });
    expect(report.checks.servedVersion).toMatchObject({ verdict, reason });
    expect(report.checks.moduleDigest).toMatchObject({
      verdict: "unknown",
      reason: "served-version-unconfirmed",
    });
  }
});

test("fails a digest only for a usable bundle of the served version", async () => {
  const mismatch = await execute({
    config: { digest: sha("different synthetic module") },
  });
  expect(mismatch.report.checks.moduleDigest).toMatchObject({
    verdict: "fail",
    reason: "digest-mismatch",
  });

  const cases: ReadonlyArray<readonly [unknown, string]> = [
    [{ ...goodBundle, id: otherVersion }, "bundle-version-mismatch"],
    [{ success: true, result: goodBundle }, "bundle-unusable"],
    [{ ...goodBundle, main_module: "other.mjs" }, "bundle-unusable"],
    [{ ...goodBundle, modules: [] }, "bundle-unusable"],
    [{ ...goodBundle, modules: [moduleEntry, moduleEntry] }, "bundle-unusable"],
    [
      {
        ...goodBundle,
        modules: [{ ...moduleEntry, content_base64: "not base64!" }],
      },
      "bundle-unusable",
    ],
    [
      { ...goodBundle, modules: [{ ...moduleEntry, content_base64: "" }] },
      "bundle-unusable",
    ],
  ];
  for (const [value, reason] of cases) {
    const { report } = await execute({
      config: { bundle: await saveFixture(value) },
    });
    expect(report.checks.moduleDigest).toMatchObject({
      verdict: "unknown",
      reason,
    });
  }

  const absent = await execute({
    config: { bundle: join(directory, "absent.json") },
  });
  expect(absent.report.checks.moduleDigest.reason).toBe("bundle-unusable");
});

test("treats an omitted bundle as unknown", async () => {
  const { fetcher } = transport();
  const args = config().filter((arg) => !arg.startsWith("--bundle="));
  const target = await Effect.runPromise(parseTarget(args));
  const report = await Effect.runPromise(run(target, secrets, fetcher));
  expect(report.checks.moduleDigest.reason).toBe("bundle-missing");
  expect(report.checks.servedVersion.verdict).toBe("pass");
});

test("rejects configuration that could change the target or owner", async () => {
  const invalid: ReadonlyArray<ReadonlyArray<string>> = [
    [],
    config({ origin: "http://laranja.example.test" }),
    config({ origin: `${origin}/` }),
    config({ origin: `${origin}:8443` }),
    config({ origin: "https://user@laranja.example.test" }),
    config({ issuer: "https://login.example.test" }),
    config({ issuer: `${issuer}/path` }),
    config({ owner: "service:verifier" }),
    config({ owner: "user:" }),
    config({ version: "latest" }),
    config({ digest: "unknown" }),
    config({ bundle: "s3://bucket/bundle.json" }),
    config({ bundle: "relative.json" }),
    config({ "owner-observation": "s3://bucket/observation.json" }),
    config({ "owner-after": "0" }),
    config({ "owner-after": "1798286400" }),
    config({ "owner-after": "-1" }),
    config({ "owner-after": "9007199254740992" }),
    config({ "owner-after": "1798286400000.1" }),
    [
      ...config({ "owner-after": "1798286400000" }),
      "--owner-after=1798286400001",
    ],
    [...config(), "--token=synthetic"],
    [...config(), "positional"],
  ];
  for (const args of invalid) {
    const error = await parseTarget(args).pipe(Effect.flip, Effect.runPromise);
    expect(error).toBe("invalid-input");
  }
});

test("omits identities, credentials, targets and raw errors from reports", async () => {
  const reports = [
    await execute(),
    await execute({
      replies: {
        version: () => Promise.reject(new Error(`leak ${clientSecret}`)),
      },
      config: {
        "owner-observation": await saveFixture(
          ownerObservation({ principal: "user:other-person" }),
        ),
      },
    }),
  ];
  const output = JSON.stringify(reports.map(({ report }) => report));
  for (const value of [
    clientId,
    clientSecret,
    owner,
    "other-person",
    issuer,
    origin,
    version,
    "leak",
    "synthetic page",
  ]) {
    expect(output).not.toContain(value);
  }
});

// Uses the real fixed deadline so the production value is exercised.
test("abandons and aborts requests that never settle", async () => {
  const hang: Reply = () => new Promise<Response>(() => undefined);
  const { calls, report } = await execute({
    replies: { root: hang, challenge: hang, version: hang },
  });
  const { moduleDigest, ownerSignIn, ...requests } = report.checks;
  expect(ownerSignIn.verdict).toBe("pass");
  for (const check of Object.values(requests)) {
    expect(check).toEqual({
      verdict: "unknown",
      reason: "timed-out",
      status: null,
    });
  }
  expect(moduleDigest.reason).toBe("served-version-unconfirmed");
  expect(calls.every(({ init }) => init.signal.aborted)).toBe(true);
}, 15_000);

test("the entrypoint rejects invalid input without echoing it", async () => {
  const child = Bun.spawn(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../tools/owner-access-probe.ts"),
      "--origin=http://do-not-echo.example.test",
    ],
    { env: {}, stdout: "pipe", stderr: "pipe" },
  );
  const [stdout, stderr, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  expect(JSON.parse(stdout)).toEqual({
    advisory: true,
    outcome: "invalid-input",
  });
  expect(stderr).toBe("");
  expect(code).toBe(2);
});
