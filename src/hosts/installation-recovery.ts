import { lstatSync, realpathSync } from "node:fs";
import { join } from "node:path";

import { Context, Effect, Option, Schema } from "effect";

import { read, sha } from "./build.ts";
import {
  InstallationIdentities,
  InstallationRoleReport,
  InstallationRoleVerifier,
  verifyInstallationRoles,
} from "./installation-roles.ts";
import { InstallationError } from "./installation.ts";
import {
  RecoveryApproval,
  RecoveryPlan,
  verifyRecovery,
} from "./recovery-pair.ts";
import {
  InstallationVerifier,
  VerificationPin,
} from "./verify-installation.ts";

const { principal, credential } = InstallationIdentities.fields.updater.fields;
const schema = Schema.String.check(Schema.isPattern(/^[a-f0-9]{64}$/)).pipe(
  Schema.brand("InstallationSchemaDigest"),
);
export const InstallationRecoveryReceipt = Schema.Struct({
  pin: VerificationPin,
  updater: Schema.Struct({ principal, credential }),
  schema,
  approval: RecoveryApproval,
  plan: RecoveryPlan,
});
const Review = Schema.Struct({
  approved: InstallationRecoveryReceipt,
  installedSchema: schema,
  compatible: Schema.Literal(true),
  holders: Schema.Tuple([Schema.Literal("updater")]),
});
export const InstallationRecoveryReport = Schema.Struct({
  ...InstallationRoleReport.fields,
  approval: RecoveryApproval,
});

// Only the independent operator supplies this service. Fence this immutable
// snapshot and its private directory for the run. Advance the verification
// epoch on any custody, approval, storage, schema or installation change.
export class InstallationRecovery extends Context.Service<
  InstallationRecovery,
  {
    readonly directory: string;
    readonly current: () => unknown;
  }
>()("laranja/hosts/InstallationRecovery") {}

const strict = { onExcessProperty: "error" } as const;
const unavailable = () => InstallationError.make({ reason: "evidence" });
const review = Schema.decodeUnknownOption(Review, strict);
const sameReview = Schema.toEquivalence(Review);
const samePin = Schema.toEquivalence(VerificationPin);
const registry = Schema.decodeUnknownOption(InstallationIdentities, strict);
const coordinatorDigest =
  VerificationPin.fields.release.fields.coordinatorDigest;

function heldFile(path: string) {
  const stat = lstatSync(path);
  return (
    stat.isFile() &&
    stat.uid === process.getuid?.() &&
    stat.nlink === 1 &&
    (stat.mode & 0o077) === 0
  );
}

export const verifyInstallationRecovery = Effect.gen(function* () {
  const custody = yield* InstallationRecovery;
  const roles = yield* InstallationRoleVerifier;
  const verifier = yield* InstallationVerifier;
  const directory = custody.directory;
  const current = yield* Schema.decodeUnknownEffect(Review)(
    custody.current(),
    strict,
  );
  const { approved, installedSchema } = current;
  const { approval, pin, plan, updater } = approved;
  const { release } = pin;
  const pilot = plan.pilot.manifest;
  const coordinator = plan.coordinator.manifest;
  // The full verifier re-encodes this same plan after checking both archives.
  // Never obtain the expected approval from the retained files.
  const bytes = yield* Schema.encodeEffect(Schema.fromJsonString(RecoveryPlan))(
    plan,
  );
  if (
    !pin.platform ||
    installedSchema !== approved.schema ||
    sha(bytes) !== approval ||
    pilot.head !== release.revision ||
    pilot.cliDigest !== release.cliDigest ||
    coordinator.cliDigest !== release.cliDigest ||
    pilot.moduleDigest !== release.moduleDigest ||
    coordinatorDigest.make(coordinator.moduleDigest) !==
      release.coordinatorDigest
  )
    return yield* unavailable();

  const expected = Buffer.from(
    yield* Schema.encodeEffect(
      Schema.fromJsonString(InstallationRecoveryReceipt),
    )(approved),
  );
  const receipt = join(directory, "installation.json");
  const files = [
    receipt,
    join(directory, approval + ".json"),
    ...(["pilot", "coordinator"] as const).flatMap((profile) => {
      const { fingerprint, moduleDigest, cliDigest } = plan[profile].manifest;
      const root = join(directory, profile);
      return [
        join(root, fingerprint + ".json"),
        join(root, moduleDigest + ".mjs"),
        join(root, cliDigest + ".cli"),
      ];
    }),
  ];
  const checkArchive = Effect.gen(function* () {
    yield* verifyRecovery(directory, approval);
    const held = yield* Effect.try({
      try: () =>
        realpathSync(directory) === directory &&
        files.every(heldFile) &&
        read(receipt, expected.length)?.equals(expected),
      catch: unavailable,
    });
    if (!held) return yield* unavailable();
  }).pipe(Effect.mapError(unavailable));

  // Check the held bytes at each independent installation probe, before
  // and after the signed challenges. Share their deadline and final fence.
  const report = yield* verifyInstallationRoles.pipe(
    Effect.provideService(InstallationVerifier, {
      current: () => verifier.current(),
      probe: (target, id) =>
        verifier.probe(target, id).pipe(Effect.tap(() => checkArchive)),
    }),
    Effect.provideService(InstallationRoleVerifier, {
      current() {
        const live = Option.getOrUndefined(registry(roles.current()));
        return live &&
          samePin(live.pin, pin) &&
          live.updater.principal === updater.principal &&
          live.updater.credential === updater.credential &&
          custody.directory === directory &&
          Option.exists(review(custody.current()), (now) =>
            sameReview(current, now),
          )
          ? live
          : undefined;
      },
      fetchKeys: roles.fetchKeys.bind(roles),
      challenge: (role, id) => roles.challenge(role, id),
    }),
  );
  return InstallationRecoveryReport.make({ ...report, approval });
}).pipe(
  Effect.mapError(unavailable),
  Effect.catchDefect(() => Effect.fail(unavailable())),
);
