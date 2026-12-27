import { join, resolve } from "node:path";

import { Clock, Config, Effect, Schema, Schedule } from "effect";

import { PlanError } from "../preview-plan/index.ts";
import { publish, read, sha } from "./build.ts";
import {
  archivePair,
  Bucket,
  gatewayControl,
  updateCloud,
  updateTransport,
} from "./cloud.ts";
import { ProductionEnvironment } from "./environment-scope.ts";
import {
  checkSwitch,
  deploymentHistory,
  promotionMessage,
  reconciledRollback,
  rollbackMessage,
  SwitchReceipt,
} from "./gateway-update-history.ts";
import { gatewayVersionBinding, Version } from "./gateway-version.ts";
import { remoteHead } from "./git.ts";
import { GatewayPreflight } from "./platform-evidence.ts";
import {
  approval,
  Deployment,
  Update,
  current,
  matches,
  observedSwitch,
} from "./platform-receipts.ts";
import { checkRecoveryDirectory } from "./recovery-pair.ts";
import { loadPair } from "./self-build.ts";
import { Lease, singleRunner } from "./successor.ts";

export { Version } from "./gateway-version.ts";
export { checkSwitch } from "./gateway-update-history.ts";
export {
  approval,
  Deployment,
  Update,
  observedSwitch,
} from "./platform-receipts.ts";
const { worker, name } = Update.fields;
const generation = Deployment.fields.id;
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
const namespace = "ENVIRONMENTS";
const scope = "ENVIRONMENT_SCOPE";
const epoch = "ENVIRONMENT_EPOCH";
const coordinatorNames = [namespace, scope, epoch];
const coordinatorBinding = Schema.Union([
  Schema.Struct({
    name: Schema.Literal(namespace),
    type: Schema.Literal("durable_object_namespace"),
    class_name: Schema.Literal("TrustedHost"),
    script_name: Schema.NonEmptyString,
    namespace_id: Schema.optionalKey(Schema.NonEmptyString),
    dispatch_namespace: Schema.optionalKey(Schema.NonEmptyString),
    environment: Schema.optionalKey(Schema.NonEmptyString),
  }),
  Schema.Struct({
    name: Schema.Literal(scope),
    type: Schema.Literal("plain_text"),
    text: ProductionEnvironment,
  }),
  Schema.Struct({
    name: Schema.Literal(epoch),
    type: Schema.Literal("plain_text"),
    text: Schema.String.check(
      Schema.isPattern(/^[1-9][0-9]{0,15}$/),
      Schema.makeFilter((value) => Number.isSafeInteger(Number(value))),
    ),
  }),
]);
const isCoordinator = Schema.is(coordinatorBinding);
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
    coordinatorBinding,
  ]),
).check(
  Schema.makeFilter((entries) => {
    const names = new Set(entries.map((entry) => entry.name));
    return (
      names.size === entries.length &&
      names.has("STORE") &&
      names.has("ACCESS_POLICY") &&
      names.has(namespace) === names.has(scope) &&
      (!names.has(epoch) || names.has(scope))
    );
  }),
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
const RecoveryGatewayBundle = GatewayBundle.check(
  Schema.makeFilter(({ main_module, modules }) => {
    const [entry] = modules;
    return (
      modules.length === 1 &&
      entry?.name === main_module &&
      Buffer.from(entry.content_base64, "base64").toString("base64") ===
        entry.content_base64
    );
  }),
);
type GatewayBundle = typeof GatewayBundle.Type;
const hasImportBinding = (bundle: GatewayBundle) =>
  bundle.bindings.some((binding) => binding.name === githubImportBinding);
export const preservesImportBinding = (
  previous: GatewayBundle,
  candidate: GatewayBundle,
) => hasImportBinding(previous) === hasImportBinding(candidate);
const coordinatorBindings = (bundle: GatewayBundle) =>
  bundle.bindings
    .filter(isCoordinator)
    .sort((a, b) => a.name.localeCompare(b.name));
const sameCoordinator = Schema.toEquivalence(Schema.Array(coordinatorBinding));
export const preservesGatewayBindings = (
  previous: GatewayBundle,
  candidate: GatewayBundle,
) =>
  preservesImportBinding(previous, candidate) &&
  sameCoordinator(
    coordinatorBindings(previous),
    coordinatorBindings(candidate),
  );

export function gatewayUploadBindings(previous: GatewayBundle) {
  const inherited = ["STORE", "ACCESS_POLICY"];
  if (hasImportBinding(previous)) inherited.push(githubImportBinding);
  for (const name of coordinatorNames)
    if (previous.bindings.some((entry) => entry.name === name))
      inherited.push(name);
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
  const historyOf = Effect.fn("update.history")(() =>
    api.query(deployments).pipe(Effect.flatMap(deploymentHistory)),
  );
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

const fresh = Effect.fn("update.fresh")(function* (lease: Lease) {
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
    !preservesGatewayBindings(old.bundle, candidate.bundle) ||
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
const switchTraffic = Effect.fn("update.switch")(function* (
  site: Effect.Success<ReturnType<typeof installation>>,
  plan: Update,
  digest: typeof approval.Type,
  rollback: typeof generation.Type | undefined,
) {
  const { previous, next, lease } = plan;
  const history = yield* site.historyOf();
  const { active } = history;
  const promotion = promotionMessage(digest);
  const dest = rollback ? current(previous) : next;
  if (!checkSwitch(active, previous, next, rollback)) return yield* fail();
  if (rollback && !observedSwitch(history, previous, next, promotion))
    return yield* fail();
  if (!rollback && (yield* Clock.currentTimeMillis) >= lease.expires)
    return yield* fail();
  const message = rollback ? rollbackMessage(digest) : promotion;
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
  return SwitchReceipt.make({
    approval: digest,
    deployment,
    version: dest,
    action: rollback ? "rolled-back" : "promoted",
  });
});
const samePreflight = Schema.toEquivalence(GatewayPreflight);

// A coordinated promotion needs a direct human Access session. The Access
// client sends only its cookie. The provider client keeps its bearer token.
export const gatewayPreflight = Effect.fn("update.preflight")(function* (
  installed: GatewayBundle,
  digest: typeof approval.Type,
) {
  if (!installed.bindings.some(isCoordinator)) return;
  const binding = installed.bindings.find((entry) => entry.name === scope);
  if (!binding) return yield* fail();
  yield* Config.Redacted("LARANJA_ACCESS_JWT");
  const expected = GatewayPreflight.make({
    kind: "gateway",
    approval: digest,
    origin: yield* Config.schema(
      GatewayPreflight.fields.origin,
      "LARANJA_ORIGIN",
    ),
    scope: binding.text,
  });
  const body = yield* Schema.encodeEffect(
    Schema.fromJsonString(GatewayPreflight),
  )(expected);
  const reply = yield* gatewayControl("/p/platform", GatewayPreflight, body);
  if (!samePreflight(expected, reply)) return yield* fail();
}, Effect.mapError(fail));

const approvedSite = Effect.fn("update.approvedSite")(function* (
  root: string,
  digest: typeof approval.Type,
) {
  const bytes = yield* local(() => read(join(root, digest + ".json")));
  if (!bytes || sha(bytes) !== digest) return yield* fail();
  const plan = yield* Schema.decodeEffect(Schema.fromJsonString(Update))(
    bytes.toString(),
    { onExcessProperty: "error" },
  );
  const site = yield* installation();
  if (
    plan.account !== site.api.id ||
    plan.worker !== site.target ||
    plan.name !== site.info.name
  )
    return yield* fail();
  return { plan, site };
});

const reconcileRollback = Effect.fn("update.reconcileRollback")(function* (
  root: string,
  digest: typeof approval.Type,
  promotion: typeof generation.Type,
) {
  const {
    plan,
    site: {
      api: { id: account },
      version,
      historyOf,
    },
  } = yield* approvedSite(root, digest);
  const destination = current(plan.previous);
  const retained = yield* version(destination, RecoveryGatewayBundle);
  const promoted = yield* version(plan.next, RecoveryGatewayBundle);
  if (
    retained.bucket !== plan.bucket ||
    promoted.bucket !== plan.bucket ||
    retained.digest !== plan.recoveryDigest ||
    !matches(plan, promoted.digest, account) ||
    !preservesGatewayBindings(retained.bundle, promoted.bundle)
  )
    return yield* fail();
  const deployment = reconciledRollback(
    yield* historyOf(),
    plan,
    digest,
    promotion,
  );
  if (!deployment) return yield* uncertain();
  return SwitchReceipt.make({
    approval: digest,
    deployment,
    version: destination,
    action: "rolled-back",
  });
});

const change = Effect.fn("update.change")(function* (
  root: string,
  digest: typeof approval.Type,
  rollback: typeof generation.Type | undefined,
) {
  const { plan, site } = yield* approvedSite(root, digest);
  const { previous, next, lease } = plan;
  const { api, version } = site;
  const dest = rollback ? current(previous) : next;
  const selected = yield* version(dest);
  if (selected.bucket !== plan.bucket) return yield* fail();
  if (rollback && selected.digest !== plan.recoveryDigest) return yield* fail();
  if (!rollback) {
    if (!matches(plan, selected.digest, api.id)) return yield* fail();
    const old = yield* version(current(previous));
    if (!preservesGatewayBindings(old.bundle, selected.bundle))
      return yield* fail();
    if ((yield* api.preview("laranja-s-" + lease.nonce)) !== selected.digest)
      return yield* fail();
    yield* fresh(lease);
    yield* gatewayPreflight(old.bundle, digest);
  }
  return yield* switchTraffic(site, plan, digest, rollback);
});

export const selfUpdate = Effect.fn("cli.selfUpdate")(
  function* (args: readonly string[]) {
    const [command, dir, key, restore] = args;
    const invalid = () => PlanError.make({ phase: "arguments" });
    if (command === "status-self" && args.length === 1) {
      const site = yield* installation();
      const { active, message, parent } = yield* site.historyOf();
      return yield* encode({
        worker: site.target,
        name: site.info.name,
        active,
        message,
        parent,
      });
    }
    if (!dir) return yield* invalid();
    const approved = Schema.decodeUnknownEffect(approval)(key).pipe(
      Effect.mapError(invalid),
    );
    const promoted = Schema.decodeUnknownEffect(generation)(restore).pipe(
      Effect.mapError(invalid),
    );
    if (command === "reconcile-rollback-self") {
      if (args.length !== 4) return yield* invalid();
      const digest = yield* approved;
      const promotion = yield* promoted;
      const root = yield* checkRecoveryDirectory(dir);
      return yield* encode(yield* reconcileRollback(root, digest, promotion));
    }
    const root = resolve(dir);
    const task = Effect.gen(function* () {
      if (command === "stage-self" && args.length === 2)
        return yield* encode(yield* stage(root));
      const digest = yield* approved;
      if (command === "promote-self" && args.length === 3)
        return yield* encode(yield* change(root, digest, undefined));
      if (command === "rollback-self" && args.length === 4)
        return yield* encode(yield* change(root, digest, yield* promoted));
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
