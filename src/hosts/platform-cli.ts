import { join } from "node:path";

import { Clock, Config, DateTime, Effect, Option, Schema } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { publish, read, sha } from "./build.ts";
import {
  archivePair,
  gatewayControl,
  updateTransport,
  verifySelf,
} from "./cloud.ts";
import { ProductionEnvironment } from "./environment-scope.ts";
import { Version } from "./gateway-version.ts";
import { remoteHead } from "./git.ts";
import {
  PlatformApproval,
  PlatformActivation,
  PlatformEvidence,
  PlatformInstallation,
  PlatformRelease,
  platformTarget,
  verifyPlatformEvidence,
  verifyPlatformActivation,
} from "./platform-evidence.ts";
import { approval, Update } from "./platform-receipts.ts";
import { checkRecoveryDirectory } from "./recovery-pair.ts";
import { RunnerStatus } from "./runner.ts";
import { loadPair } from "./self-build.ts";
import { selfUpdate } from "./self-update.ts";

const command = Schema.Literal("platform-evidence");
const source = [
  Schema.NonEmptyString,
  approval,
  ProductionEnvironment,
  Schema.NonEmptyString,
] as const;
const prepareArgs = Schema.Tuple([
  command,
  Schema.Literal("prepare"),
  ...source,
]);
const argsSchema = Schema.Tuple([
  command,
  ...source,
  Schema.NonEmptyString,
  Schema.NonEmptyString,
  Schema.NonEmptyString,
]);
const invalid = () => PlanError.make({ phase: "arguments" });
const refused = () => PlanError.make({ phase: "update" });
const failed = () => PlanError.make({ phase: "store" });
const strict = { onExcessProperty: "error" } as const;
const file = Effect.fnUntraced(function* (path: string) {
  const bytes = yield* Effect.try({
    try: () => read(path, 65536),
    catch: failed,
  });
  if (!bytes) return yield* failed();
  return yield* Effect.try({
    try: () =>
      new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes),
    catch: failed,
  });
});
const { account, worker, origin } = PlatformInstallation.fields;
const { promotion, offer, status } = PlatformEvidence.fields;

const Snapshot = Schema.Struct({
  origin,
  version: Version,
  observedAt: PlatformEvidence.fields.observedAt,
  observation: PlatformEvidence.fields.observation,
  report: RunnerStatus,
});
const snapshotCodec = Schema.fromJsonString(Snapshot);
const observeArgs = Schema.Tuple([
  Schema.Literal("platform-evidence"),
  Schema.Literal("observe"),
  Version,
]);

// Observe in a separate Access session. The Cloudflare operator never needs
// the observer's credentials. Assembly preserves the original timestamp.
const observe = Effect.fn("platform.observe")(function* (
  args: readonly string[],
) {
  const [, , version] = yield* Schema.decodeUnknownEffect(observeArgs)(
    args,
  ).pipe(Effect.mapError(invalid));
  const token = yield* Config.option(
    Config.Redacted("CLOUDFLARE_API_TOKEN"),
  ).pipe(Effect.mapError(refused));
  if (Option.isSome(token)) return yield* refused();
  const address = yield* Config.schema(origin, "LARANJA_ORIGIN").pipe(
    Effect.mapError(refused),
  );
  const observedAt = yield* Clock.currentTimeMillis;
  const observation = yield* verifySelf(version).pipe(
    Effect.catchTag("PlanError", () => Effect.succeed(null)),
  );
  const report = yield* gatewayControl("/p/runner", RunnerStatus);
  const snapshot = yield* Schema.decodeUnknownEffect(Snapshot)(
    { origin: address, version, observedAt, observation, report },
    strict,
  ).pipe(Effect.mapError(refused));
  return yield* Schema.encodeEffect(snapshotCodec)(snapshot).pipe(
    Effect.mapError(failed),
  );
});

const save = (root: string, filename: string, encoded: string) =>
  Effect.try({
    try: () => publish(join(root, filename + ".json"), Buffer.from(encoded)),
    catch: failed,
  });
const encodeActivation = Schema.encodeEffect(
  Schema.fromJsonString(PlatformActivation),
);
const readApprovedPair = Effect.fn("platform.readPair")(function* (
  dir: string,
  digest: typeof approval.Type,
  scope: typeof ProductionEnvironment.Type,
  proofPath: string,
) {
  const root = yield* checkRecoveryDirectory(dir);
  const target = yield* platformTarget(scope, yield* file(proofPath)).pipe(
    Effect.mapError(refused),
  );
  const plan = yield* file(join(root, digest + ".json"));
  if (sha(plan) !== digest) return yield* refused();
  const update = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    plan,
    strict,
  ).pipe(Effect.mapError(refused));
  if (
    update.lease.branch !== "main" ||
    update.manifest.head !== target.candidateHead
  )
    return yield* refused();
  const pair = yield* loadPair(
    root,
    target.candidateHead,
    update.manifest.fingerprint,
  );
  const installation = yield* Config.all({
    account: Config.schema(account, "CLOUDFLARE_ACCOUNT_ID"),
    worker: Config.schema(worker, "LARANJA_WORKER_ID"),
    origin: Config.schema(origin, "LARANJA_ORIGIN"),
  }).pipe(Effect.mapError(refused));
  if (
    update.account !== installation.account ||
    update.worker !== installation.worker
  )
    return yield* refused();
  yield* archivePair(pair, "verify").pipe(Effect.provide(updateTransport));
  return {
    root,
    target,
    installation,
    plan,
    update,
    manifest: pair.manifestBytes.toString("utf8"),
  };
});

const requireCurrentTip = Effect.fnUntraced(function* (update: Update) {
  if ((yield* remoteHead(update.lease.branch)) !== update.manifest.head)
    return yield* refused();
});

const settled = (report: typeof RunnerStatus.Type) =>
  report?.phase === "activated" ||
  report?.phase === "restored" ||
  report?.phase === "failed";

const live = Schema.Struct({
  worker,
  name: Update.fields.name,
  active: status.fields.active,
});
const prepare = Effect.fn("platform.prepare")(function* (
  args: readonly string[],
) {
  const [, , dir, digest, scope, proofPath] = yield* Schema.decodeUnknownEffect(
    prepareArgs,
  )(args).pipe(Effect.mapError(invalid));
  const { root, target, installation, plan, update, manifest } =
    yield* readApprovedPair(dir, digest, scope, proofPath);
  yield* requireCurrentTip(update);
  const observedAt = yield* Clock.currentTimeMillis;
  const { worker, name, active } = yield* Schema.decodeEffect(
    Schema.fromJsonString(live),
  )(yield* selfUpdate(["status-self"])).pipe(Effect.mapError(refused));
  if (worker !== installation.worker || name !== update.name)
    return yield* refused();
  // This is a proposed review record. Only the independent approver can
  // admit it to CONTROL. No credentials or deployment writes are delegated.
  const review = PlatformApproval.make({
    target,
    installation,
    approval: digest,
  });
  const activation = yield* Schema.decodeEffect(PlatformActivation)(
    { kind: "gateway", plan, manifest, live: active, observedAt },
    strict,
  ).pipe(Effect.mapError(refused));
  yield* verifyPlatformActivation(
    activation,
    target,
    review,
    yield* DateTime.now,
    null,
  ).pipe(Effect.mapError(refused));
  const encoded = yield* Schema.encodeEffect(
    Schema.fromJsonString(PlatformApproval),
  )(review).pipe(Effect.mapError(failed));
  yield* save(root, "review-" + digest + "-" + target.evidence, encoded);
  yield* save(
    root,
    "gateway-" + digest + "-" + observedAt,
    yield* encodeActivation(activation).pipe(Effect.mapError(failed)),
  );
  return yield* Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown))({
    target,
    approval: digest,
    observedAt,
  }).pipe(Effect.mapError(failed));
});

export const platformEvidenceCommand = Effect.fn("cli.platformEvidence")(
  function* (args: readonly string[]) {
    if (args[1] === "observe") return yield* observe(args);
    if (args[1] === "prepare") return yield* prepare(args);
    const [
      ,
      dir,
      digest,
      scope,
      proofPath,
      promotionPath,
      offerPath,
      snapshotPath,
    ] = yield* Schema.decodeUnknownEffect(argsSchema)(args).pipe(
      Effect.mapError(invalid),
    );
    const { root, target, installation, plan, update, manifest } =
      yield* readApprovedPair(dir, digest, scope, proofPath);
    const promoted = yield* Schema.decodeEffect(
      Schema.fromJsonString(promotion),
    )(yield* file(promotionPath), strict).pipe(Effect.mapError(refused));
    const staged = yield* Schema.decodeEffect(Schema.fromJsonString(offer))(
      yield* file(offerPath),
      strict,
    ).pipe(Effect.mapError(refused));
    const snapshot = yield* Schema.decodeEffect(snapshotCodec)(
      yield* file(snapshotPath),
      strict,
    ).pipe(Effect.mapError(refused));
    if (
      promoted.approval !== digest ||
      snapshot.version !== update.next ||
      snapshot.origin !== installation.origin
    )
      return yield* refused();
    const { origin, observedAt, report, observation } = snapshot;
    // Pending offers may still lead to activation. Check the tip before
    // reading deployment history and checking observation freshness.
    if (!settled(report)) yield* requireCurrentTip(update);
    const history = yield* Schema.decodeEffect(Schema.fromJsonString(status))(
      yield* selfUpdate(["status-self"]),
      strict,
    ).pipe(Effect.mapError(refused));
    const observed = {
      origin,
      plan,
      manifest,
      promotion: promoted,
      status: history,
      offer: staged,
      observedAt,
    };
    const data = yield* Schema.decodeEffect(PlatformEvidence)(
      { ...observed, target, observation, report },
      strict,
    ).pipe(Effect.mapError(refused));
    const view = yield* verifyPlatformEvidence(
      data,
      target,
      installation,
      yield* DateTime.now,
    ).pipe(Effect.mapError(refused));
    const encoded = yield* Schema.encodeEffect(
      Schema.fromJsonString(PlatformEvidence),
    )(data).pipe(Effect.mapError(failed));
    const suffix = view.releaseId + "-" + observedAt;
    yield* save(root, "platform-" + suffix, encoded);
    if (
      observation &&
      (report?.phase === "staged" || report?.phase === "requested")
    ) {
      const activation = yield* encodeActivation({
        kind: "runner",
        ...observed,
        observation,
      }).pipe(Effect.mapError(failed));
      yield* save(root, "runner-" + suffix, activation);
    }
    return yield* Schema.encodeEffect(Schema.fromJsonString(PlatformRelease))(
      view,
    ).pipe(Effect.mapError(failed));
  },
);
