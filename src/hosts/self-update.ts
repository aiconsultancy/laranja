import { join, resolve } from "node:path";

import { Clock, Config, Effect, Schema, Schedule } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { publish, read, sha } from "./build.ts";
import {
  account,
  archivePair,
  Bucket,
  updateCloud,
  updateTransport,
} from "./cloud.ts";
import { gatewayVersionBinding, uuid, Version } from "./gateway-version.ts";
import { remoteHead } from "./git.ts";
import { SelfManifest, loadPair } from "./self-build.ts";
import { Lease, singleRunner } from "./successor.ts";

export { Version } from "./gateway-version.ts";
const generation = uuid.pipe(Schema.brand("GatewayDeployment"));
const worker = Schema.String.check(Schema.isPattern(/^[a-f0-9]{32}$/)).pipe(
  Schema.brand("GatewayId"),
);
const name = Schema.String.check(
  Schema.isPattern(/^laranja-[a-z0-9-]{1,54}$/),
).pipe(Schema.brand("GatewayName"));
export const approval = Schema.String.check(
  Schema.isPattern(/^[a-f0-9]{64}$/),
).pipe(Schema.brand("GatewayApproval"));
export const Deployment = Schema.Struct({
  id: generation,
  versions: Schema.Tuple([
    Schema.Struct({ version_id: Version, percentage: Schema.Literal(100) }),
  ]),
});
type Deployment = typeof Deployment.Type;
export const Update = Schema.Struct({
  account,
  worker,
  name,
  bucket: Bucket,
  previous: Deployment,
  recoveryDigest: Lease.fields.digest,
  next: Version,
  manifest: SelfManifest,
  lease: Lease,
});
type Update = typeof Update.Type;
const module = Schema.Struct({
  name: Schema.String,
  content_base64: Schema.NonEmptyString,
  content_type: Schema.String,
});
const VersionMetadataBinding = Schema.Struct({
  name: Schema.Literal(gatewayVersionBinding),
  type: Schema.Literal("version_metadata"),
});
const githubImportBinding = "GITHUB_IMPORT_TOKEN";
const bindings = Schema.Array(
  Schema.Union([
    Schema.Struct({
      name: Schema.Literals(["ACCESS_POLICY", githubImportBinding]),
      type: Schema.Literal("secret_text"),
    }),
    Schema.Struct({
      name: Schema.Literal("STORE"),
      type: Schema.Literal("r2_bucket"),
      bucket_name: Bucket,
    }),
    VersionMetadataBinding,
  ]),
).check(
  Schema.makeFilter(
    (entries) =>
      new Set(entries.map((entry) => entry.name)).size === entries.length &&
      entries.some((entry) => entry.name === "STORE") &&
      entries.some((entry) => entry.name === "ACCESS_POLICY"),
  ),
);
export const GatewayBundle = Schema.Struct({
  id: Version,
  usage_model: Schema.Literal("standard"),
  limits: Schema.optionalKey(Schema.Never),
  placement: Schema.optionalKey(Schema.Never),
  assets: Schema.optionalKey(Schema.Never),
  main_module: Schema.Literal("gateway.mjs"),
  compatibility_date: Schema.Literal("2026-01-01"),
  compatibility_flags: Schema.Tuple([Schema.Literal("nodejs_compat")]),
  modules: Schema.Array(module),
  bindings,
});
export const StagedGatewayBundle = GatewayBundle.check(
  Schema.makeFilter((v) =>
    v.bindings.some((binding) => binding.name === gatewayVersionBinding),
  ),
);
type GatewayBundle = typeof GatewayBundle.Type;
const hasImportBinding = (bundle: GatewayBundle) =>
  bundle.bindings.some((binding) => binding.name === githubImportBinding);
export const preservesImportBinding = (
  previous: GatewayBundle,
  candidate: GatewayBundle,
) => hasImportBinding(previous) === hasImportBinding(candidate);
export function gatewayUploadBindings(previous: GatewayBundle) {
  const inherited = ["STORE", "ACCESS_POLICY"];
  if (hasImportBinding(previous)) inherited.push(githubImportBinding);
  return [
    ...inherited.map((name) => ({
      name,
      type: "inherit",
      version_id: previous.id,
    })),
    VersionMetadataBinding.make({
      name: gatewayVersionBinding,
      type: "version_metadata",
    }),
  ];
}
const fail = () => PlanError.make({ phase: "update" });
const uncertain = () => PlanError.make({ phase: "unconfirmed" });
const preflight = (error: unknown) =>
  Schema.is(PlanError)(error) &&
  (error.phase === "unconfirmed" || error.phase === "arguments")
    ? error
    : fail();
const local = <A>(op: () => A) => Effect.try({ try: op, catch: fail });
const encode = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const current = (d: Deployment) => d.versions[0].version_id;
export function checkSwitch(
  live: Deployment,
  previous: Deployment,
  next: typeof Version.Type,
  rollback: typeof generation.Type | undefined,
) {
  if (next === current(previous)) return false;
  return rollback === undefined
    ? live.id === previous.id && current(live) === current(previous)
    : live.id === rollback && current(live) === next;
}

const installation = Effect.fn("update.installation")(function* () {
  const api = yield* updateCloud();
  const target = yield* Config.schema(worker, "LARANJA_WORKER_ID");
  const path = "workers/" + target;
  const info = yield* Schema.decodeUnknownEffect(
    Schema.Struct({
      id: worker,
      name,
      subdomain: Schema.Struct({
        enabled: Schema.Literal(false),
        previews_enabled: Schema.Literal(false),
      }),
    }),
  )(yield* api.query(path));
  if (info.id !== target) return yield* fail();
  const deployments = "scripts/" + info.name + "/deployments";
  const historyOf = Effect.fn("update.history")(function* () {
    const history = yield* Schema.decodeUnknownEffect(
      Schema.Struct({ deployments: Schema.NonEmptyArray(Schema.Unknown) }),
    )(yield* api.query(deployments));
    const active = yield* Schema.decodeUnknownEffect(Deployment)(
      history.deployments[0],
    );
    const message = Schema.decodeUnknownOption(
      Schema.Struct({
        annotations: Schema.Struct({ "workers/message": Schema.String }),
      }),
    )(history.deployments[0]);
    const parent = Schema.decodeUnknownOption(Deployment)(
      history.deployments[1],
    );
    return {
      active,
      message:
        message._tag === "Some"
          ? message.value.annotations["workers/message"]
          : undefined,
      parent: parent._tag === "Some" ? parent.value : undefined,
    };
  });
  const version = Effect.fn("update.version")(function* (
    id: typeof Version.Type,
    schema: typeof GatewayBundle = GatewayBundle,
  ) {
    const v = yield* Schema.decodeUnknownEffect(schema)(
      yield* api.query(path + "/versions/" + id + "?include=modules"),
    );
    const store = v.bindings.find((b) => b.name === "STORE");
    const entry = v.modules.find((m) => m.name === v.main_module);
    if (v.id !== id || !entry || !store) return yield* fail();
    return {
      bucket: store.bucket_name,
      bundle: v,
      digest: Lease.fields.digest.make(
        sha(Buffer.from(entry.content_base64, "base64")),
      ),
    };
  });
  return { api, target, path, info, deployments, historyOf, version };
});

const fresh = Effect.fn("update.fresh")(function* (lease: typeof Lease.Type) {
  if (
    lease.phase !== "ready" ||
    !lease.resources ||
    (yield* remoteHead(lease.branch)) !== lease.head ||
    (yield* Clock.currentTimeMillis) >= lease.expires
  )
    return yield* fail();
});
const stage = Effect.fn("update.stage")(function* (root: string) {
  const lease = yield* Schema.decodeEffect(Schema.fromJsonString(Lease))(
    yield* local(() => read(join(root, "lease.json"))?.toString() ?? ""),
  );
  const pair = yield* loadPair(root, lease.head, lease.fingerprint);
  const { api, target, path, info, historyOf, version } = yield* installation();
  const preview = "laranja-s-" + lease.nonce;
  if (
    api.id !== lease.account ||
    lease.digest !== pair.manifest.moduleDigest ||
    preview === info.name
  )
    return yield* fail();
  yield* fresh(lease);
  yield* archivePair(pair, "verify");
  if ((yield* api.preview(preview)) !== lease.digest) return yield* fail();
  yield* fresh(lease);
  const previous = (yield* historyOf()).active;
  const old = yield* version(current(previous));
  const backup = yield* encode(old.bundle);
  yield* local(() =>
    publish(join(root, previous.id + ".backup.json"), Buffer.from(backup)),
  );
  const upload = yield* api.query(path + "/versions", {
    main_module: "gateway.mjs",
    compatibility_date: old.bundle.compatibility_date,
    compatibility_flags: old.bundle.compatibility_flags,
    modules: [
      {
        name: "gateway.mjs",
        content_type: "application/javascript+module",
        content_base64: pair.worker.toString("base64"),
      },
    ],
    bindings: gatewayUploadBindings(old.bundle),
  });
  const next = (yield* Schema.decodeUnknownEffect(
    Schema.Struct({ id: Version }),
  )(upload)).id;
  const candidate = yield* version(next, StagedGatewayBundle);
  if (
    candidate.bucket !== old.bucket ||
    !preservesImportBinding(old.bundle, candidate.bundle) ||
    candidate.bundle.modules.length !== 1 ||
    candidate.digest !== lease.digest ||
    !checkSwitch((yield* historyOf()).active, previous, next, undefined)
  )
    return yield* fail();
  const plan = Update.make({
    account: api.id,
    worker: target,
    name: info.name,
    bucket: old.bucket,
    previous,
    recoveryDigest: old.digest,
    next,
    manifest: pair.manifest,
    lease,
  });
  const bytes = Buffer.from(yield* encode(plan));
  const digest = approval.make(sha(bytes));
  yield* local(() => publish(join(root, digest + ".json"), bytes));
  return { approval: digest, plan };
});
const matches = (
  plan: Update,
  digest: typeof Lease.Type.digest,
  site: typeof account.Type,
) => {
  const { lease, manifest } = plan;
  return (
    digest === manifest.moduleDigest &&
    lease.digest === digest &&
    lease.head === manifest.head &&
    lease.fingerprint === manifest.fingerprint &&
    lease.account === site
  );
};
type History = Effect.Success<
  ReturnType<Effect.Success<ReturnType<typeof installation>>["historyOf"]>
>;
export function observedSwitch(
  history: History,
  source: Deployment,
  dest: typeof Version.Type,
  message: string,
) {
  return (
    history.active.id !== source.id &&
    history.message === message &&
    history.parent?.id === source.id &&
    current(history.parent) === current(source) &&
    current(history.active) === dest
  );
}
const switchTraffic = Effect.fn("update.switch")(function* (
  site: Effect.Success<ReturnType<typeof installation>>,
  plan: Update,
  digest: typeof approval.Type,
  rollback: typeof generation.Type | undefined,
) {
  const { previous, next, lease } = plan;
  const history = yield* site.historyOf();
  const { active } = history;
  const promotion = "Laranja promote " + digest;
  const dest = rollback ? current(previous) : next;
  if (!checkSwitch(active, previous, next, rollback)) return yield* fail();
  if (rollback && !observedSwitch(history, previous, next, promotion))
    return yield* fail();
  if (!rollback && (yield* Clock.currentTimeMillis) >= lease.expires)
    return yield* fail();
  const message = rollback ? "Laranja rollback " + digest : promotion;
  // Never retry the mutation. A missing reply is resolved through deployment history.
  yield* site.api
    .query(site.deployments, {
      strategy: "percentage",
      versions: [{ version_id: dest, percentage: 100 }],
      annotations: { "workers/message": message },
    })
    .pipe(Effect.timeout("30 seconds"), Effect.ignore);
  const observe = Effect.gen(function* () {
    const after = yield* site.historyOf();
    if (!observedSwitch(after, active, dest, message)) return yield* fail();
    return after.active.id;
  });
  const deployment = yield* observe.pipe(
    Effect.retry({ times: 5, schedule: Schedule.spaced("2 seconds") }),
    Effect.timeout("45 seconds"),
    Effect.mapError(uncertain),
  );
  return {
    approval: digest,
    deployment,
    version: dest,
    action: rollback ? "rolled-back" : "promoted",
  };
});
const sameSite = (
  plan: Update,
  site: Effect.Success<ReturnType<typeof installation>>,
) =>
  plan.account === site.api.id &&
  plan.worker === site.target &&
  plan.name === site.info.name;
const validRecovery = (
  rollback: typeof generation.Type | undefined,
  digest: typeof Lease.Type.digest,
  plan: Update,
) => !rollback || digest === plan.recoveryDigest;
const change = Effect.fn("update.change")(function* (
  root: string,
  digest: typeof approval.Type,
  rollback: typeof generation.Type | undefined,
) {
  const bytes = yield* local(() => read(join(root, digest + ".json")));
  if (!bytes || sha(bytes) !== digest) return yield* fail();
  const plan = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    bytes.toString(),
    { onExcessProperty: "error" },
  );
  const { previous, next, lease } = plan;
  const site = yield* installation();
  if (!sameSite(plan, site)) return yield* fail();
  const { api, version } = site;
  const dest = rollback ? current(previous) : next;
  const selected = yield* version(dest);
  if (selected.bucket !== plan.bucket) return yield* fail();
  if (!validRecovery(rollback, selected.digest, plan)) return yield* fail();
  if (!rollback) {
    if (!matches(plan, selected.digest, api.id)) return yield* fail();
    const old = yield* version(current(previous));
    if (!preservesImportBinding(old.bundle, selected.bundle))
      return yield* fail();
    if ((yield* api.preview("laranja-s-" + lease.nonce)) !== selected.digest)
      return yield* fail();
    yield* fresh(lease);
  }
  return yield* switchTraffic(site, plan, digest, rollback);
});

export const selfUpdate = Effect.fn("cli.selfUpdate")(
  function* (args: readonly string[]) {
    const [command, dir, key, restore] = args;
    const invalid = () => PlanError.make({ phase: "arguments" });
    if (command === "status-self" && args.length === 1) {
      const site = yield* installation();
      return yield* encode({
        worker: site.target,
        name: site.info.name,
        ...(yield* site.historyOf()),
      });
    }
    if (!dir) return yield* invalid();
    const root = resolve(dir);
    const task = Effect.gen(function* () {
      if (command === "stage-self" && args.length === 2)
        return yield* encode(yield* stage(root));
      const digest = yield* Schema.decodeUnknownEffect(approval)(key).pipe(
        Effect.mapError(invalid),
      );
      if (command === "promote-self" && args.length === 3)
        return yield* encode(yield* change(root, digest, undefined));
      if (command === "rollback-self" && args.length === 4)
        return yield* encode(
          yield* change(
            root,
            digest,
            yield* Schema.decodeUnknownEffect(generation)(restore).pipe(
              Effect.mapError(invalid),
            ),
          ),
        );
      return yield* invalid();
    });
    return yield* singleRunner(root, task.pipe(Effect.mapError(preflight)));
  },
  (effect) =>
    effect.pipe(
      Effect.provide(updateTransport),
      Effect.mapError(preflight),
      Effect.timeout("12 minutes"),
      Effect.mapError((e) => (Schema.is(PlanError)(e) ? e : uncertain())),
    ),
);
