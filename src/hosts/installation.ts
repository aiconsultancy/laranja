import { Context, Effect, Schema } from "effect";

import { Policy, Principal } from "./access.ts";
import { hash } from "./import-site.ts";
import { account, ZoneId } from "./platform-receipts.ts";
import { Origin } from "./release-origin.ts";
import { CliDigest } from "./runner.ts";

const domain = (name: string) => Schema.is(Origin)("https://" + name);
const host = Schema.String.check(Schema.makeFilter(domain)).pipe(
  Schema.brand("InstallationHost"),
);
const owner = Schema.String.check(
  Schema.isMaxLength(254),
  Schema.makeFilter((email) => {
    const [local, suffix] = email.split("@");
    return (
      !!local &&
      local.length <= 64 &&
      /^[a-z0-9][a-z0-9_+-]*(\.[a-z0-9_+-]+)*$/.test(local) &&
      !!suffix &&
      domain(suffix) &&
      email === local + "@" + suffix
    );
  }),
).pipe(Schema.brand("InstallationOwner"));
const version = Schema.String.check(
  Schema.isPattern(/^v[0-9]+\.[0-9]+\.[0-9]+$/),
).pipe(Schema.brand("InstallationVersion"));
const Plan = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("InstallationPlan"),
);

export { Plan as InstallationPlan };

export const InstallationTarget = Schema.Struct({
  account,
  host,
  owner,
  version,
});
export const InstallationInspection = Schema.Union([
  Schema.Struct({
    ...InstallationTarget.fields,
    state: Schema.Literals(["new", "partial"]),
    plan: Plan,
  }),
  Schema.Struct({
    ...InstallationTarget.fields,
    state: Schema.Literal("installed"),
  }),
]);

// Only the trusted reader can supply the verified binary pin and cloud facts.
// A null resource means confirmed absence. An inconclusive read must fail.
const Pin = Schema.Struct({ version, cliDigest: CliDigest });
const AccessDigest = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("InstallationAccessDigest"));
export const maxOwnerProviderLength = 128;
export const InstallationApplication = Schema.Struct({
  host,
  issuer: Policy.fields.issuer,
  audience: Policy.fields.audience,
  provider: Schema.String.check(
    Schema.isMaxLength(maxOwnerProviderLength),
    Schema.isPattern(/^[a-zA-Z0-9_-]+$/),
  ).pipe(Schema.brand("OwnerIdentityProviderId")),
});
const Ingress = Schema.Union([
  Schema.Struct({ plan: Plan, state: Schema.Literal("partial") }),
  Schema.Struct({
    plan: Plan,
    state: Schema.Literal("complete"),
    policyDigest: AccessDigest,
    application: Schema.optionalKey(InstallationApplication),
  }),
]);
const Gateway = Schema.Union([
  Schema.Struct({
    plan: Plan,
    state: Schema.Literal("staged"),
    noServingRoutes: Schema.Literal(true),
    alternateUrlsDenied: Schema.Literal(true),
  }),
  Schema.Struct({
    plan: Plan,
    state: Schema.Literal("serving"),
    allRoutesProtected: Schema.Literal(true),
    alternateUrlsDenied: Schema.Literal(true),
  }),
]);
export const InstallationEvidence = Schema.Struct({
  host,
  zone: Schema.Struct({
    account,
    id: ZoneId,
    name: Schema.String.check(Schema.makeFilter(domain)).pipe(
      Schema.brand("InstallationZone"),
    ),
    active: Schema.Literal(true),
    authoritativeForHost: Schema.Literal(true),
  }),
  access: Schema.Struct({
    account,
    issuer: Policy.fields.issuer,
    owner,
    // Independently resolved user:<subject> for this issuer and owner address.
    ownerPrincipal: Principal.check(Schema.isPattern(/^user:/)),
    intendedPolicyDigest: AccessDigest,
    eligible: Schema.Literal(true),
  }),
  permissionsConfirmed: Schema.Literal(true),
  journal: Schema.NullOr(
    Schema.Struct({
      plan: Plan,
      phase: Schema.Literals(["reserved", "complete"]),
    }),
  ),
  resources: Schema.Struct({
    hostnameBinding: Schema.NullOr(Plan),
    ingress: Schema.NullOr(Ingress),
    stores: Schema.NullOr(Plan),
    coordinator: Schema.NullOr(Plan),
    workflows: Schema.NullOr(Plan),
    gateway: Schema.NullOr(Gateway),
    project: Schema.NullOr(Plan),
  }),
});

export class InstallationError extends Schema.TaggedError<InstallationError>()(
  "InstallationError",
  {
    reason: Schema.Literals([
      "target",
      "release",
      "evidence",
      "reconcile",
      "conflict",
      "changed",
    ]),
  },
) {}

// A provisioning adapter must refuse reads while the operator journal is
// frozen, even if the inventory appears complete.
export class InstallationReader extends Context.Service<
  InstallationReader,
  {
    readonly pin: typeof Pin.Encoded;
    readonly read: (
      target: typeof InstallationTarget.Type,
    ) => Effect.Effect<unknown, InstallationError>;
  }
>()("laranja/hosts/InstallationReader") {}

const strict = { onExcessProperty: "error" } as const;
const refuse = (reason: InstallationError["reason"]) =>
  InstallationError.make({ reason });

function safeIngress({
  host: expected,
  resources,
  access,
}: typeof InstallationEvidence.Type) {
  const { gateway, ingress, hostnameBinding } = resources;
  if (gateway?.state === "serving" && !hostnameBinding) return false;
  if (ingress?.state === "complete")
    return (
      ingress.policyDigest === access.intendedPolicyDigest &&
      (!ingress.application ||
        (ingress.application.host === expected &&
          ingress.application.issuer === access.issuer))
    );
  return gateway?.state !== "serving";
}

function stateOf(
  evidence: typeof InstallationEvidence.Type,
  plan: typeof Plan.Type,
) {
  const { journal, resources } = evidence;
  const entries = Object.values(resources).map((resource) =>
    typeof resource === "string" ? resource : (resource?.plan ?? null),
  );
  if (!journal) return entries.every((entry) => entry === null) ? "new" : null;
  if (
    journal.plan !== plan ||
    entries.some((entry) => entry !== null && entry !== plan) ||
    !safeIngress(evidence)
  )
    return null;
  if (journal.phase === "reserved") return "partial";
  return resources.gateway?.state === "serving" &&
    entries.every((entry) => entry === plan)
    ? "installed"
    : null;
}

const inspect = Effect.fnUntraced(function* (input: unknown) {
  const target = yield* Schema.decodeUnknownEffect(InstallationTarget)(
    input,
    strict,
  ).pipe(Effect.mapError(() => refuse("target")));
  const reader = yield* InstallationReader;
  const pin = yield* Schema.decodeEffect(Pin)(reader.pin, strict).pipe(
    Effect.mapError(() => refuse("release")),
  );
  if (target.version !== pin.version) return yield* refuse("release");
  const raw = yield* reader.read(target);
  const evidence = yield* Schema.decodeUnknownEffect(InstallationEvidence)(
    raw,
    strict,
  ).pipe(Effect.mapError(() => refuse("evidence")));
  const { zone, access } = evidence;
  if (
    zone.account !== target.account ||
    access.account !== target.account ||
    access.owner !== target.owner ||
    evidence.host !== target.host ||
    !("." + target.host).endsWith("." + zone.name)
  )
    return yield* refuse("conflict");

  // Progress varies across retries. The immutable inputs, encoded in a fixed
  // order with a delimiter excluded by every schema, identify one plan.
  const plan = Plan.make(
    hash(
      [
        "laranja/installation/v1",
        target.account,
        target.host,
        target.owner,
        target.version,
        pin.cliDigest,
        zone.id,
        zone.name,
        access.issuer,
        access.ownerPrincipal,
        access.intendedPolicyDigest,
      ].join("\0"),
    ),
  );
  const state = stateOf(evidence, plan);
  if (!state) return yield* refuse("conflict");
  return { target, plan, state, evidence, pin } as const;
});

export const installedOwner = Effect.fn("installation.installedOwner")(
  function* (input: unknown) {
    const { target, plan, state, evidence } = yield* inspect(input);
    const { ingress } = evidence.resources;
    if (
      state !== "installed" ||
      ingress?.state !== "complete" ||
      !ingress.application
    )
      return yield* refuse("conflict");
    const { issuer, provider, audience } = ingress.application;
    return {
      target,
      plan,
      issuer,
      provider,
      audience,
      ownerPrincipal: evidence.access.ownerPrincipal,
    };
  },
);

export const inspectInstallation = Effect.fn("installation.inspect")(function* (
  input: unknown,
) {
  const { target, plan, state } = yield* inspect(input);
  if (state === "installed")
    return InstallationInspection.make({ ...target, state });
  return InstallationInspection.make({ ...target, state, plan });
});

// A completed repeat still has to match the original immutable inputs.
export const confirmedInventory = Effect.fnUntraced(function* (
  input: unknown,
  expected: unknown,
) {
  const plan = yield* Schema.decodeUnknownEffect(Plan)(expected).pipe(
    Effect.mapError(() => refuse("changed")),
  );
  const current = yield* inspect(input);
  if (current.plan !== plan) return yield* refuse("changed");
  return current;
});

export const confirmInstallation = Effect.fn("installation.confirm")(function* (
  input: unknown,
  expected: unknown,
) {
  const { target, state, plan } = yield* confirmedInventory(input, expected);
  if (state === "installed") return yield* refuse("changed");
  return InstallationInspection.make({ ...target, state, plan });
});
