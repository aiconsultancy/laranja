import { realpathSync } from "node:fs";
import { join, sep } from "node:path";

import { type DateTime, Effect, Schema } from "effect";

import { read, sha } from "../src/hosts/build.ts";
import { IntegratedMain } from "../src/hosts/integrated-stamp.ts";
import { PlatformApproval } from "../src/hosts/platform-evidence.ts";
import { SelfManifest } from "../src/hosts/platform-receipts.ts";
import {
  comparePlatformStamp,
  PlatformStampRecord,
} from "../src/hosts/platform-stamp.ts";
import {
  checkRecoveryDirectory,
  RecoveryApproval,
  RecoveryPlan,
  verifyRecovery,
} from "../src/hosts/recovery-pair.ts";
import { PlanError } from "../src/preview-plan/index.ts";

// The operator authenticates this association separately from both archives.
// Never take a candidate's own plan digest as the approved recovery record.
export const PlatformRecoveryRecord = Schema.Struct({
  platform: PlatformApproval,
  approval: RecoveryApproval,
  plan: RecoveryPlan,
});
const samePlatform = Schema.toEquivalence(PlatformApproval);
const sameManifest = Schema.toEquivalence(SelfManifest);
const strict = { onExcessProperty: "error" } as const;
const unavailable = () => PlanError.make({ phase: "evidence" });

export const comparePlatformRecovery = Effect.fn("platform.compareRecovery")(
  function* (
    directory: string,
    retained: unknown,
    record: unknown,
    reports: unknown,
    capturedAt: DateTime.Utc,
  ) {
    const { platform, plan, approval } = yield* Schema.decodeUnknownEffect(
      PlatformRecoveryRecord,
    )(retained, strict);
    const saved = yield* Schema.decodeUnknownEffect(PlatformStampRecord)(
      record,
      strict,
    );
    const pair = saved.main.inputs.pair;
    const { coordinator, pilot } = plan;
    if (
      !pair ||
      !samePlatform(platform, saved.approved) ||
      !sameManifest(pair, pilot.manifest) ||
      coordinator.manifest.cliDigest !== pair.cliDigest ||
      sha(
        yield* Schema.encodeEffect(Schema.fromJsonString(RecoveryPlan))(plan),
      ) !== approval
    )
      return yield* unavailable();

    // Full verification re-encodes the same plan from the retained files.
    // A pilot-only recovery cannot confirm a coordinator handover.
    yield* verifyRecovery(directory, approval);
    // Keep the existing build-index lock. Never initialise a missing archive.
    const index = yield* checkRecoveryDirectory(
      (yield* IntegratedMain).directory,
    );
    const expected = yield* Schema.encodeEffect(
      Schema.fromJsonString(SelfManifest),
    )(pair);
    const matches = yield* Effect.try({
      try: () => {
        const archive = realpathSync(directory) + sep;
        const integrated = realpathSync(index) + sep;
        if (archive.startsWith(integrated) || integrated.startsWith(archive))
          return false;
        const bytes = read(join(index, pair.fingerprint + ".json"));
        return (
          bytes &&
          bytes.equals(Buffer.from(expected)) &&
          sha(bytes) === pilot.manifestDigest
        );
      },
      catch: unavailable,
    });
    if (!matches) return yield* unavailable();
    const stamp = yield* comparePlatformStamp(saved, reports, capturedAt);
    return {
      ...stamp,
      recovery: {
        approval,
        coordinatorDigest: coordinator.manifest.moduleDigest,
      },
    } as const;
  },
  (effect) =>
    effect.pipe(
      Effect.mapError(unavailable),
      Effect.catchDefect(() => Effect.fail(unavailable())),
    ),
);
