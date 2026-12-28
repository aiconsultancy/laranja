import process from "node:process";
import { parseArgs } from "node:util";

import {
  Config,
  Context,
  DateTime,
  Effect,
  Layer,
  Option,
  Redacted,
  Schema,
  Stream,
} from "effect";

import { Policy } from "../src/hosts/access.ts";
import { sha } from "../src/hosts/build.ts";
import { Version } from "../src/hosts/gateway-version.ts";
import { Origin } from "../src/hosts/release-origin.ts";
import { readGatewayVersion } from "../src/hosts/verify-self.ts";
import { Build } from "../src/preview-plan/index.ts";
import { Principal } from "../src/release/index.ts";

const limits = {
  timeoutMillis: 5_000,
  ownerObservationBytes: 1_024,
  ownerObservationAgeMs: 300_000,
  bundleBytes: 16 * 1_024 * 1_024,
} as const;

const Owner = Principal.check(
  Schema.makeFilter((id) => id.startsWith("user:")),
);
// Bun.file also accepts s3:// locations, so only an absolute local path is valid.
const ProbeFilePath = Schema.String.check(
  Schema.isPattern(/^\/[^\0\r\n]{1,1023}$/),
).pipe(Schema.brand("GatewayProbeFilePath"));
// Rollback can restore an identical version, so only the operator's confirmed
// recovery time tells a fresh owner observation from an earlier one.
// Do not accept Unix seconds as an ineffective January 1970 checkpoint.
export const OwnerAfter = Schema.Int.check(
  Schema.isBetween({
    minimum: 1_000_000_000_000,
    maximum: 8_640_000_000_000_000,
  }),
).pipe(Schema.brand("OwnerRecoveryBoundary"));

export const OwnerTarget = Schema.Struct({
  origin: Origin,
  issuer: Policy.fields.issuer,
  owner: Owner,
});
export const Target = Schema.Struct({
  ...OwnerTarget.fields,
  version: Version,
  digest: Build.fields.moduleDigest,
  bundle: Schema.optionalKey(ProbeFilePath),
  ownerObservation: Schema.optionalKey(ProbeFilePath),
  ownerAfter: Schema.optionalKey(OwnerAfter),
});
export type Target = typeof Target.Type;

export const TargetFingerprint = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("OwnerProbeTargetFingerprint"));
export const targetFingerprint = ({
  origin,
  issuer,
  owner,
  version,
  digest,
}: Pick<Target, "origin" | "issuer" | "owner" | "version" | "digest">) =>
  TargetFingerprint.make(
    sha([origin, issuer, owner, version, digest].join("\n")),
  );

const ownerObservationFields = {
  origin: Origin,
  observedAt: Schema.Int.check(Schema.isGreaterThan(0)),
};
const OwnerObservation = Schema.Union([
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("identity"),
    servedVersion: Schema.optionalKey(Version),
    principal: Principal,
    read: Schema.Boolean,
  }),
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("access-denied"),
    issuer: Policy.fields.issuer,
  }),
  Schema.Struct({
    ...ownerObservationFields,
    kind: Schema.Literal("gateway-denied"),
    status: Schema.Literals([401, 403]),
  }),
]);
const StrictBase64 = Schema.String.check(
  Schema.makeFilter(
    (value) =>
      value.length > 0 &&
      Buffer.from(value, "base64").toString("base64") === value,
  ),
);
const Bundle = Schema.Struct({
  id: Version,
  main_module: Schema.Literal("gateway.mjs"),
  modules: Schema.Tuple([
    Schema.Struct({
      name: Schema.Literal("gateway.mjs"),
      content_base64: StrictBase64,
    }),
  ]),
});

const decodeTarget = Schema.decodeUnknownEffect(Target);
const decodeOwnerObservation = Schema.decodeEffect(
  Schema.fromJsonString(OwnerObservation),
  { onExcessProperty: "error" },
);
const decodeBundle = Schema.decodeEffect(Schema.fromJsonString(Bundle));
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

export const ownerFailures = [
  "access-denied",
  "identity-mismatch",
  "gateway-read-denied",
  "gateway-denied",
] as const;
const Failure = Schema.Literals([
  "unhealthy-status",
  "not-challenged",
  "version-mismatch",
  "digest-mismatch",
  ...ownerFailures,
]);
const Inconclusive = Schema.Literals([
  "timed-out",
  "unreachable",
  "unexpected-response",
  "unreadable-response",
  "owner-observation-missing",
  "owner-observation-unusable",
  "owner-observation-target-mismatch",
  "owner-observation-version-unconfirmed",
  "owner-observation-version-mismatch",
  "owner-observation-outside-window",
  "credentials-missing",
  "credentials-malformed",
  "credentials-refused",
  "bundle-missing",
  "bundle-unusable",
  "bundle-version-mismatch",
  "served-version-unconfirmed",
]);
const status = Schema.NullOr(
  Schema.Union([
    Schema.Literal(0),
    Schema.Int.check(Schema.isBetween({ minimum: 100, maximum: 599 })),
  ]),
);
export const Verdict = Schema.Union([
  Schema.Struct({
    status,
    verdict: Schema.Literal("pass"),
    reason: Schema.Null,
  }),
  Schema.Struct({ status, verdict: Schema.Literal("fail"), reason: Failure }),
  Schema.Struct({
    status,
    verdict: Schema.Literal("unknown"),
    reason: Inconclusive,
  }),
]);
export type Verdict = typeof Verdict.Type;

const pass = (status: number | null = null): Verdict => ({
  verdict: "pass",
  reason: null,
  status,
});
const fail = (
  reason: typeof Failure.Type,
  status: number | null = null,
): Verdict => ({
  verdict: "fail",
  reason,
  status,
});
const unknown = (
  reason: typeof Inconclusive.Type,
  status: number | null = null,
): Verdict => ({ verdict: "unknown", reason, status });

type Path = "/" | "/p/identity" | "/p/gateway-version";
type RequestHeaders = Readonly<Record<string, string>>;

/** Every request carries exactly these controls; the literals keep them fixed. */
export interface ProbeInit {
  readonly method: "GET";
  readonly redirect: "manual";
  readonly cache: "no-store";
  readonly credentials: "omit";
  readonly headers: RequestHeaders;
  readonly signal: AbortSignal;
  readonly tls: { readonly rejectUnauthorized: true };
}
export type Fetch = (url: string, init: ProbeInit) => Promise<Response>;

type Secret = Option.Option<Redacted.Redacted<string>>;
export interface Secrets {
  readonly clientId: Secret;
  readonly clientSecret: Secret;
}

const clientIdPattern = /^[A-Za-z0-9_-]{1,128}\.access$/;
const credentialPattern = /^[A-Za-z0-9._~-]{1,256}$/;

class ProbeTransport extends Context.Service<
  ProbeTransport,
  {
    readonly get: (
      url: string,
      init: ProbeInit,
    ) => Effect.Effect<Response, "unreachable">;
  }
>()("laranja/tools/ProbeTransport") {
  static readonly layer = (send: Fetch) =>
    Layer.succeed(ProbeTransport, {
      get: (url, init) =>
        Effect.tryPromise({
          try: () => send(url, init),
          catch: () => "unreachable" as const,
        }),
    });
}
const streamOf = (evaluate: () => ReadableStream<Uint8Array>) =>
  Stream.fromReadableStream({
    evaluate,
    onError: () => "unreadable" as const,
  });

const bodyOf = (
  response: Response,
): Stream.Stream<Uint8Array, "unreadable"> => {
  const { body } = response;
  return body === null ? Stream.empty : streamOf(() => body);
};

/** Send one bounded request. Leaving the scope aborts any unread body. */
const probe = Effect.fn("OwnerAccessProbe.probe")(function* (
  origin: Target["origin"],
  path: Path,
  headers: RequestHeaders,
  judge: (response: Response) => Effect.Effect<Verdict>,
) {
  const transport = yield* ProbeTransport;
  return yield* Effect.gen(function* () {
    const signal = yield* Effect.abortSignal;
    const response = yield* transport.get(`${origin}${path}`, {
      method: "GET",
      redirect: "manual",
      cache: "no-store",
      credentials: "omit",
      headers: { "cache-control": "no-cache", ...headers },
      signal,
      tls: { rejectUnauthorized: true },
    });
    return yield* judge(response);
  }).pipe(
    Effect.scoped,
    Effect.timeoutOption(limits.timeoutMillis),
    Effect.match({
      onFailure: () => unknown("unreachable"),
      onSuccess: (verdict) =>
        Option.getOrElse(verdict, () => unknown("timed-out")),
    }),
  );
});

const redirectStatuses = new Set([301, 302, 303, 307, 308]);
export const isChallengeStatus = (status: number | null) =>
  status !== null &&
  (status === 401 || status === 403 || redirectStatuses.has(status));
export const isSuccessStatus = (status: number | null) =>
  status !== null && status >= 200 && status < 300;

/** Recognise a refusal or the configured issuer's login, without following it. */
const isChallenge = (response: Response, target: Target) => {
  const { status } = response;
  if (!isChallengeStatus(status)) return false;
  if (status === 401 || status === 403) return true;
  const location = response.headers.get("location");
  if (location === null || !URL.canParse(location)) return false;
  const url = new URL(location);
  const login = "/cdn-cgi/access/login";
  const host = target.origin.slice("https://".length);
  return (
    url.origin === target.issuer &&
    url.username === "" &&
    url.password === "" &&
    (url.pathname === login || url.pathname === `${login}/${host}`)
  );
};

const checkPublicHttp = (target: Target) =>
  probe(target.origin, "/", {}, ({ status }) => {
    if (isSuccessStatus(status)) return Effect.succeed(pass(status));
    return Effect.succeed(
      status >= 400
        ? fail("unhealthy-status", status)
        : unknown("unexpected-response", status),
    );
  });

const checkProtectedRoute = (target: Target) =>
  probe(target.origin, "/p/identity", {}, (response) => {
    const { status } = response;
    if (isChallenge(response, target)) return Effect.succeed(pass(status));
    return Effect.succeed(
      isSuccessStatus(status)
        ? fail("not-challenged", status)
        : unknown("unexpected-response", status),
    );
  });

const checkServedVersion = Effect.fn("OwnerAccessProbe.servedVersion")(
  function* (target: Target, secrets: Secrets) {
    const { clientId, clientSecret } = secrets;
    if (Option.isNone(clientId) || Option.isNone(clientSecret)) {
      return unknown("credentials-missing");
    }
    const id = Redacted.value(clientId.value);
    const secret = Redacted.value(clientSecret.value);
    if (!clientIdPattern.test(id) || !credentialPattern.test(secret)) {
      return unknown("credentials-malformed");
    }
    return yield* probe(
      target.origin,
      "/p/gateway-version",
      { "cf-access-client-id": id, "cf-access-client-secret": secret },
      Effect.fn("OwnerAccessProbe.judgeVersion")(function* (response) {
        const { status } = response;
        if (isChallenge(response, target)) {
          return unknown("credentials-refused", status);
        }
        if (status !== 200) return unknown("unexpected-response", status);
        const served = yield* readGatewayVersion(status, bodyOf(response)).pipe(
          Effect.match({ onFailure: () => null, onSuccess: (value) => value }),
        );
        if (served === null) return unknown("unreadable-response", status);
        return served === target.version
          ? pass(status)
          : fail("version-mismatch", status);
      }),
    );
  },
);

const readLocalFile = Effect.fn("OwnerAccessProbe.readFile")(
  function* (path: typeof ProbeFilePath.Type, limit: number) {
    const bytes = yield* Effect.tryPromise({
      try: () =>
        Bun.file(path)
          .slice(0, limit + 1)
          .arrayBuffer(),
      catch: () => "unreadable" as const,
    });
    if (bytes.byteLength > limit)
      return yield* Effect.fail("too-large" as const);
    return yield* Effect.try({
      try: () => new TextDecoder("utf-8", { fatal: true }).decode(bytes),
      catch: () => "unreadable" as const,
    });
  },
  (effect) => effect.pipe(Effect.timeout(limits.timeoutMillis)),
);

const checkOwnerSignIn = Effect.fn("OwnerAccessProbe.ownerSignIn")(function* (
  target: Target,
  startedAt: number,
) {
  if (target.ownerObservation === undefined)
    return unknown("owner-observation-missing");
  const sample = yield* readLocalFile(
    target.ownerObservation,
    limits.ownerObservationBytes,
  ).pipe(Effect.flatMap(decodeOwnerObservation), Effect.option);
  if (Option.isNone(sample)) return unknown("owner-observation-unusable");
  const { origin, observedAt } = sample.value;
  if (origin !== target.origin)
    return unknown("owner-observation-target-mismatch");
  if (
    observedAt > startedAt ||
    startedAt - observedAt > limits.ownerObservationAgeMs ||
    (target.ownerAfter !== undefined && observedAt <= target.ownerAfter)
  )
    return unknown("owner-observation-outside-window");
  const observation = sample.value;
  if (observation.kind === "access-denied")
    return observation.issuer === target.issuer
      ? fail("access-denied")
      : unknown("owner-observation-target-mismatch");
  if (observation.kind === "gateway-denied")
    return fail("gateway-denied", observation.status);
  if (observation.servedVersion === undefined)
    return unknown("owner-observation-version-unconfirmed");
  if (observation.servedVersion !== target.version)
    return unknown("owner-observation-version-mismatch");
  if (observation.principal !== target.owner) return fail("identity-mismatch");
  return observation.read ? pass() : fail("gateway-read-denied");
});

const readBundle = (path: Target["bundle"]) =>
  path === undefined
    ? Effect.succeedNone
    : readLocalFile(path, limits.bundleBytes).pipe(
        Effect.flatMap(decodeBundle),
        Effect.option,
      );

/** Bind the exported provider bytes to the version reported by the runtime. */
const checkModuleDigest = (
  target: Target,
  served: Verdict,
  bundle: Option.Option<typeof Bundle.Type>,
): Verdict => {
  if (target.bundle === undefined) return unknown("bundle-missing");
  if (Option.isNone(bundle)) return unknown("bundle-unusable");
  const { id, modules } = bundle.value;
  if (id !== target.version) return unknown("bundle-version-mismatch");
  if (served.verdict !== "pass") return unknown("served-version-unconfirmed");
  return sha(Buffer.from(modules[0].content_base64, "base64")) === target.digest
    ? pass()
    : fail("digest-mismatch");
};

export const summarise = (checks: Readonly<Record<string, Verdict>>) => {
  const verdicts = Object.values(checks).map(({ verdict }) => verdict);
  if (verdicts.includes("fail")) return "failed";
  return verdicts.includes("unknown") ? "unknown" : "passed";
};

const measure = Effect.fn("OwnerAccessProbe.run")(function* (
  target: Target,
  secrets: Secrets,
) {
  const startedAt = yield* DateTime.now;
  const observedAt = DateTime.formatIso(startedAt);
  const [publicHttp, protectedRoute, servedVersion, ownerSignIn, bundle] =
    yield* Effect.all(
      [
        checkPublicHttp(target),
        checkProtectedRoute(target),
        checkServedVersion(target, secrets),
        checkOwnerSignIn(target, DateTime.toEpochMillis(startedAt)),
        readBundle(target.bundle),
      ],
      { concurrency: 5 },
    );
  const checks = {
    publicHttp,
    protectedRoute,
    servedVersion,
    moduleDigest: checkModuleDigest(target, servedVersion, bundle),
    ownerSignIn: { ...ownerSignIn, method: "manual-browser" as const },
  };
  return {
    advisory: true,
    observedAt,
    ownerAfter: target.ownerAfter ?? null,
    targetFingerprint: targetFingerprint(target),
    outcome: summarise(checks),
    checks,
  } as const;
});

export const run = (target: Target, secrets: Secrets, send: Fetch) =>
  measure(target, secrets).pipe(Effect.provide(ProbeTransport.layer(send)));

const invalidInput = () => "invalid-input" as const;
const epochMillisPattern = /^[1-9][0-9]*$/;

export const parseTarget = Effect.fn("OwnerAccessProbe.parseTarget")(function* (
  args: ReadonlyArray<string>,
) {
  const values = yield* Effect.try({
    try: () =>
      parseArgs({
        args: [...args],
        options: {
          origin: { type: "string" },
          issuer: { type: "string" },
          owner: { type: "string" },
          version: { type: "string" },
          digest: { type: "string" },
          bundle: { type: "string" },
          "owner-observation": { type: "string" },
          // Collected so a repeated boundary is refused, not overridden.
          "owner-after": { type: "string", multiple: true },
        },
        strict: true,
        allowPositionals: false,
      }).values,
    catch: invalidInput,
  });
  const {
    "owner-observation": ownerObservation,
    "owner-after": boundaries = [],
    ...target
  } = values;
  const [boundary, ...duplicates] = boundaries;
  if (
    duplicates.length > 0 ||
    (boundary !== undefined && !epochMillisPattern.test(boundary))
  )
    return yield* Effect.fail(invalidInput());
  return yield* decodeTarget({
    ...target,
    ...(ownerObservation === undefined ? {} : { ownerObservation }),
    ...(boundary === undefined ? {} : { ownerAfter: Number(boundary) }),
  }).pipe(Effect.mapError(invalidInput));
});

const secret = (name: string) => Config.option(Config.Redacted(name));
const secretConfig = Config.all({
  clientId: secret("LARANJA_CLIENT_ID"),
  clientSecret: secret("LARANJA_CLIENT_SECRET"),
});

export const exitCodes = {
  passed: 0,
  failed: 1,
  unknown: 2,
  "invalid-input": 2,
} as const;

// This executable supplies Bun's native Fetch implementation to the transport.
// oxlint-disable-next-line effecttsgo/global-fetch
const send: Fetch = (url, init) => fetch(url, init);

const main = Effect.gen(function* () {
  // Bun's fetch tracing prints request headers, including credentials.
  if (Bun.env["BUN_CONFIG_VERBOSE_FETCH"] !== undefined) {
    return yield* Effect.fail(invalidInput());
  }
  const target = yield* parseTarget(Bun.argv.slice(2));
  const secrets = yield* secretConfig;
  return yield* run(target, secrets, send);
}).pipe(
  // Drop the cause: parse and decode errors quote their input.
  Effect.match({
    onFailure: () => ({ advisory: true, outcome: invalidInput() }) as const,
    onSuccess: (report) => report,
  }),
  Effect.catchDefect(() =>
    Effect.succeed({ advisory: true, outcome: "unknown" } as const),
  ),
  Effect.flatMap((report) =>
    encodeJson(report).pipe(
      Effect.flatMap((line) =>
        Effect.tryPromise({
          try: () => Bun.write(Bun.stdout, line + "\n"),
          catch: () => "unwritable-output" as const,
        }),
      ),
      Effect.as(exitCodes[report.outcome]),
    ),
  ),
  Effect.match({
    onFailure: () => exitCodes.unknown,
    onSuccess: (code) => code,
  }),
);

if (import.meta.main) process.exit(await Effect.runPromise(main));
