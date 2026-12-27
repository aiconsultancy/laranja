import { mkdtemp } from "node:fs/promises";
import { join } from "node:path";

import { Effect, Option, Redacted, Schema } from "effect";

import { parseTarget, run, type Fetch } from "../tools/owner-access-probe.ts";

const origin = "https://lockout.example.test";
const issuer = "https://lockout-example.cloudflareaccess.com";
const owner = "user:example-owner";
const secrets = {
  clientId: Option.some(Redacted.make("synthetic-verifier.access")),
  clientSecret: Option.some(Redacted.make("synthetic-verifier-secret")),
};
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const writeJson = (path: string, value: unknown) =>
  encodeJson(value).pipe(
    Effect.flatMap((json) => Effect.promise(() => Bun.write(path, json))),
  );

type BrowserObservation = {
  readonly observedAt: number;
} & (
  | {
      readonly kind: "identity";
      readonly servedVersion?: string;
      readonly read: boolean;
    }
  | { readonly kind: "gateway-denied"; readonly status: 401 | 403 }
);

interface LockoutEvidence {
  readonly expected: { readonly version: string; readonly digest: string };
  readonly servedVersion: string;
  readonly bundle: unknown;
  readonly observation?: BrowserObservation;
  readonly ownerAfter?: number;
}

const transport =
  (servedVersion: string): Fetch =>
  async (url) => {
    switch (url) {
      case `${origin}/`:
        return new Response("synthetic gateway");
      case `${origin}/p/identity`:
        return new Response(null, { status: 403 });
      case `${origin}/p/gateway-version`:
        return Response.json({ version: servedVersion });
      default:
        throw new Error("unexpected probe request");
    }
  };

// The caller owns the temporary directory and supplies the provider export
// separately from the approved version and digest.
export const runLockoutProbe = Effect.fnUntraced(function* (
  directory: string,
  { expected, servedVersion, bundle, observation, ownerAfter }: LockoutEvidence,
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
    const sample =
      observation.kind === "identity"
        ? { ...observation, origin, principal: owner }
        : { ...observation, origin };
    yield* writeJson(ownerPath, sample);
    args.push(`--owner-observation=${ownerPath}`);
  }
  if (ownerAfter !== undefined) args.push(`--owner-after=${ownerAfter}`);
  const target = yield* parseTarget(args);
  return yield* run(target, secrets, transport(servedVersion));
});
