import { Context, Effect, Schema } from "effect";

import { Policy } from "./access.ts";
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
export const InstallationEvidence = Schema.Struct({
  host,
  zone: Schema.Struct({
    account,
    id: ZoneId,
    name: Schema.String.check(Schema.makeFilter(domain)).pipe(
      Schema.brand("InstallationZone"),
    ),
    active: Schema.Literal(true),
  }),
  access: Schema.Struct({
    account,
    issuer: Policy.fields.issuer,
    owner,
    policyDigest: Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
      Schema.brand("InstallationAccessDigest"),
    ),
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
    ingress: Schema.NullOr(Plan),
    stores: Schema.NullOr(Plan),
    coordinator: Schema.NullOr(Plan),
    workflows: Schema.NullOr(Plan),
    gateway: Schema.NullOr(Plan),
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
      "conflict",
      "changed",
    ]),
  },
) {}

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

function stateOf(
  { journal, resources }: typeof InstallationEvidence.Type,
  plan: typeof Plan.Type,
) {
  const entries = Object.values(resources);
  if (!journal) return entries.every((entry) => entry === null) ? "new" : null;
  if (
    journal.plan !== plan ||
    entries.some((entry) => entry !== null && entry !== plan)
  )
    return null;
  if (resources.gateway && !resources.ingress) return null;
  if (journal.phase === "reserved") return "partial";
  return entries.every((entry) => entry === plan) ? "installed" : null;
}

export const inspectInstallation = Effect.fn("installation.inspect")(function* (
  input: unknown,
) {
  const target = yield* Schema.decodeUnknownEffect(InstallationTarget)(
    input,
    strict,
  ).pipe(Effect.mapError(() => refuse("target")));
  const reader = yield* InstallationReader;
  const pin = yield* Schema.decodeEffect(Pin)(reader.pin, strict).pipe(
    Effect.mapError(() => refuse("release")),
  );
  if (target.version !== pin.version) return yield* refuse("release");
  const evidence = yield* reader.read(target).pipe(
    Effect.flatMap((raw) =>
      Schema.decodeUnknownEffect(InstallationEvidence)(raw, strict),
    ),
    Effect.mapError(() => refuse("evidence")),
  );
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
        access.policyDigest,
      ].join("\0"),
    ),
  );
  const state = stateOf(evidence, plan);
  if (!state) return yield* refuse("conflict");
  if (state === "installed")
    return InstallationInspection.make({ ...target, state });
  return InstallationInspection.make({ ...target, state, plan });
});

export const confirmInstallation = Effect.fn("installation.confirm")(function* (
  input: unknown,
  expected: unknown,
) {
  const plan = yield* Schema.decodeUnknownEffect(Plan)(expected).pipe(
    Effect.mapError(() => refuse("changed")),
  );
  const current = yield* inspectInstallation(input);
  if (current.state === "installed" || current.plan !== plan)
    return yield* refuse("changed");
  return current;
});
