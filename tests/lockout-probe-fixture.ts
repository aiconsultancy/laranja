import { mkdtemp, writeFile } from "node:fs/promises";
import { join } from "node:path";
import process from "node:process";

import { Clock, Effect, Option, Redacted, Schema } from "effect";

import {
  gatewayVersionBinding,
  gatewayVersionHeader,
} from "../src/hosts/gateway-version.ts";
import { parseTarget, run, type Fetch } from "../tools/owner-access-probe.ts";
import { fixture, issuer, sign, worker } from "./site-fixture.ts";

const origin = "https://lockout.example.test";
const owner = "user:owner";
export const lockoutTarget = { origin, issuer, owner };
const verifierId = "synthetic-verifier.access";
const verifierSecret = "synthetic-verifier-secret";
const secrets = {
  clientId: Option.some(Redacted.make(verifierId)),
  clientSecret: Option.some(Redacted.make(verifierSecret)),
};
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const decodeJson = Schema.decodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeJson = (path: string, value: unknown) =>
  encodeJson(value).pipe(
    Effect.flatMap((json) => Effect.promise(() => Bun.write(path, json))),
  );

type LockoutEvidence = {
  readonly expected: { readonly version: string; readonly digest: string };
  readonly bundle: unknown;
  readonly observation?: Effect.Success<ReturnType<typeof observeOwner>>;
  readonly ownerAfter?: number;
  readonly refuseVerifier?: boolean;
} & (
  | { readonly fetch: Fetch; readonly servedVersion?: never }
  | { readonly servedVersion: string; readonly fetch?: never }
);

const gatewayResponse = (
  url: string,
  version: string | null,
  assertion?: string,
) =>
  worker.fetch(
    new Request(url, {
      headers: assertion ? { "Cf-Access-Jwt-Assertion": assertion } : {},
    }),
    {
      ...fixture().env,
      ...(version === null ? {} : { [gatewayVersionBinding]: { id: version } }),
    },
  );

const decodeIdentity = Schema.decodeUnknownEffect(
  Schema.Struct({
    principal: Schema.String,
    read: Schema.Boolean,
  }),
);

// Model the manual browser step with a synthetic signed Access assertion. The
// saved evidence still contains only the observed identity, version and time.
export const observeOwner = Effect.fnUntraced(function* (
  servedVersion: string | null,
  access: "allowed" | "refused" = "allowed",
) {
  const jwt = yield* Effect.promise(() =>
    sign(
      "owner",
      access === "refused" ? { aud: "incorrect-synthetic-audience" } : {},
    ),
  );
  const response = yield* Effect.promise(() =>
    gatewayResponse(`${origin}/p/identity`, servedVersion, jwt),
  );
  return yield* readOwner(response);
});

export const readOwner = Effect.fnUntraced(function* (response: Response) {
  const observedAt = yield* Clock.currentTimeMillis;
  if (response.status === 401 || response.status === 403)
    return {
      kind: "gateway-denied",
      origin,
      observedAt,
      status: response.status,
    } as const;
  if (response.status !== 200 || response.redirected)
    return yield* Effect.fail("owner-response-unconfirmed" as const);
  const identity = yield* decodeIdentity(
    yield* Effect.promise(() => response.json()),
  );
  const version = response.headers.get(gatewayVersionHeader);
  return {
    kind: "identity",
    origin,
    observedAt,
    ...identity,
    ...(version === null ? {} : { servedVersion: version }),
  } as const;
});

export const transport =
  (
    dispatch: (
      url: string,
      signal: AbortSignal,
      assertion?: string,
    ) => Promise<Response>,
  ): Fetch =>
  async (url, init) => {
    switch (url) {
      case `${origin}/`:
      case `${origin}/p/identity`:
        return dispatch(url, init.signal);
      case `${origin}/p/gateway-version`:
        if (
          init.headers["cf-access-client-id"] !== verifierId ||
          init.headers["cf-access-client-secret"] !== verifierSecret
        )
          return new Response(null, { status: 403 });
        return dispatch(url, init.signal, await sign(""));
      default:
        throw new Error("unexpected probe request");
    }
  };

// The caller owns the temporary directory and supplies the provider export
// separately from the approved version and digest.
export const runLockoutProbe = Effect.fnUntraced(function* (
  directory: string,
  {
    expected,
    servedVersion,
    bundle,
    observation,
    ownerAfter,
    refuseVerifier,
    fetch,
  }: LockoutEvidence,
) {
  const root = yield* Effect.promise(() => mkdtemp(join(directory, "probe-")));
  const bundlePath = join(root, "bundle.json");
  const ownerPath = join(root, "owner.json");
  yield* writeJson(bundlePath, bundle);

  const args = [
    `--origin=${origin}`,
    `--issuer=${issuer}`,
    `--owner=${owner}`,
    `--version=${expected.version}`,
    `--digest=${expected.digest}`,
    `--bundle=${bundlePath}`,
  ];
  if (observation !== undefined) {
    yield* writeJson(ownerPath, observation);
    args.push(`--owner-observation=${ownerPath}`);
  }
  if (ownerAfter !== undefined) args.push(`--owner-after=${ownerAfter}`);
  const target = yield* parseTarget(args);
  const send =
    fetch ??
    transport((url, _signal, assertion) =>
      url === origin + "/"
        ? Promise.resolve(new Response("synthetic public site"))
        : gatewayResponse(url, servedVersion, assertion),
    );
  return yield* run(target, secrets, (url, init) =>
    refuseVerifier && url === origin + "/p/gateway-version"
      ? Promise.resolve(new Response(null, { status: 403 }))
      : send(url, init),
  );
});

export const runLockoutReport = Effect.fnUntraced(function* (
  directory: string,
  files: Readonly<Record<string, string | Uint8Array>>,
) {
  const root = yield* Effect.promise(() => mkdtemp(join(directory, "report-")));
  yield* Effect.forEach(
    Object.entries(files),
    ([name, contents]) =>
      Effect.promise(() =>
        writeFile(join(root, name), contents, { mode: 0o600 }),
      ),
    { discard: true },
  );
  const { stdout, stderr, exitCode } = Bun.spawnSync(
    [
      process.execPath,
      "--no-env-file",
      join(import.meta.dir, "../tools/report-lockout.ts"),
      root,
    ],
    {
      env: {},
      stdin: "ignore",
      stdout: "pipe",
      stderr: "pipe",
      timeout: 3_000,
    },
  );
  return {
    report: yield* decodeJson(stdout.toString()),
    stderr: stderr.toString(),
    exitCode,
  };
});
