import { test, expect } from "bun:test";

import { Effect, Schema, type Brand } from "effect";

import {
  deploymentHistory,
  reconciledRollback,
} from "../src/hosts/gateway-update-history.ts";
import {
  Deployment,
  GatewayBundle,
  StagedGatewayBundle,
  approval,
  Update,
  checkSwitch,
  gatewayUploadBindings,
  observedSwitch,
  preservesGatewayBindings,
  preservesImportBinding,
  selfUpdate,
  Version,
} from "../src/hosts/self-update.ts";
type Has<B extends string, T extends Brand.Brand<B>> = T;
export type IdChecks = [
  Has<"GatewayVersion", typeof Version.Type>,
  Has<"GatewayApproval", typeof approval.Type>,
  Has<"GatewayDeployment", typeof Deployment.Type.id>,
  Has<"GatewayId", typeof Update.Type.worker>,
  Has<"GatewayName", typeof Update.Type.name>,
];
const id = "22222222-2222-4222-8222-222222222222";
const before = "33333333-3333-4333-8333-333333333333";
const after = "44444444-4444-4444-8444-444444444444";
const previous = { id, versions: [{ version_id: before, percentage: 100 }] };
const policyBinding = { name: "ACCESS_POLICY", type: "secret_text" };
const importBinding = { name: "GITHUB_IMPORT_TOKEN", type: "secret_text" };
const storeBinding = {
  name: "STORE",
  type: "r2_bucket",
  bucket_name: "private-store",
};
const versionBinding = {
  name: "CF_VERSION_METADATA",
  type: "version_metadata",
};
const legacyBundle = {
  id: before,
  usage_model: "standard",
  main_module: "gateway.mjs",
  compatibility_date: "2026-01-01",
  compatibility_flags: ["nodejs_compat"],
  modules: [
    {
      name: "gateway.mjs",
      content_type: "application/javascript+module",
      content_base64: "YWJj",
    },
  ],
  bindings: [policyBinding, storeBinding],
};

test("existing gateway versions accept an optional import secret and staging requires version metadata", () => {
  for (const extra of [[], [importBinding]]) {
    const original = {
      ...legacyBundle,
      bindings: [...legacyBundle.bindings, ...extra],
    };
    const withMetadata = {
      ...original,
      bindings: [versionBinding, ...original.bindings],
    };
    expect(Schema.is(GatewayBundle)(original)).toBe(true);
    expect(Schema.is(GatewayBundle)(withMetadata)).toBe(true);
    expect(Schema.is(StagedGatewayBundle)(withMetadata)).toBe(true);
    expect(Schema.is(StagedGatewayBundle)(original)).toBe(false);
  }
});

test("staging inherits only the existing bindings from the exact previous version", () => {
  const original = Schema.decodeUnknownSync(GatewayBundle)(legacyBundle);
  const withImport = Schema.decodeUnknownSync(GatewayBundle)({
    ...legacyBundle,
    bindings: [
      ...legacyBundle.bindings,
      { ...importBinding, text: "synthetic", value: "synthetic" },
      versionBinding,
    ],
  });
  expect(withImport.bindings).toEqual<readonly unknown[]>([
    ...legacyBundle.bindings,
    importBinding,
    versionBinding,
  ]);
  const inherit = (name: string) => ({
    name,
    type: "inherit",
    version_id: before,
  });
  const required = [inherit("STORE"), inherit("ACCESS_POLICY")];
  expect(gatewayUploadBindings(original)).toEqual<readonly unknown[]>([
    ...required,
    versionBinding,
  ]);
  expect(gatewayUploadBindings(withImport)).toEqual<readonly unknown[]>([
    ...required,
    inherit("GITHUB_IMPORT_TOKEN"),
    versionBinding,
  ]);
});

test("a candidate preserves the original gateway's import binding presence", () => {
  for (const previousBindings of [[], [importBinding]]) {
    const original = Schema.decodeUnknownSync(GatewayBundle)({
      ...legacyBundle,
      bindings: [...legacyBundle.bindings, ...previousBindings],
    });
    for (const candidateBindings of [[], [importBinding]]) {
      const candidate = Schema.decodeUnknownSync(StagedGatewayBundle)({
        ...legacyBundle,
        id: after,
        bindings: [
          ...legacyBundle.bindings,
          ...candidateBindings,
          versionBinding,
        ],
      });
      expect(preservesImportBinding(original, candidate)).toBe(
        previousBindings.length === candidateBindings.length,
      );
    }
  }
});

test("gateway versions reject missing, duplicate and unexpected bindings", () => {
  for (const bindings of [
    [policyBinding, versionBinding],
    [storeBinding, versionBinding],
    [policyBinding, storeBinding, policyBinding],
    [policyBinding, storeBinding, storeBinding],
    [policyBinding, storeBinding, versionBinding, versionBinding],
    [policyBinding, storeBinding, importBinding, importBinding],
    [policyBinding, storeBinding, { ...importBinding, type: "plain_text" }],
    [policyBinding, storeBinding, { ...importBinding, name: "OTHER" }],
    [policyBinding, storeBinding, { ...versionBinding, name: "OTHER" }],
    [policyBinding, storeBinding, { ...versionBinding, type: "plain_text" }],
  ]) {
    const changed = { ...legacyBundle, bindings };
    expect(Schema.is(GatewayBundle)(changed)).toBe(false);
    expect(Schema.is(StagedGatewayBundle)(changed)).toBe(false);
  }
});

test("a split or malformed deployment cannot become a recovery point", () => {
  expect(Schema.is(Deployment)(previous)).toBe(true);
  expect(
    Schema.is(Deployment)({
      ...previous,
      versions: [...previous.versions, ...previous.versions],
    }),
  ).toBe(false);
  expect(Schema.is(Deployment)({ ...previous, id: "../other" })).toBe(false);
});
test("promotion and recovery each require the expected deployment and exact version", () => {
  const old = Schema.decodeUnknownSync(Deployment)(previous);
  const next = Schema.decodeSync(Version)(after);
  const active = Schema.decodeSync(Deployment)({
    id: after,
    versions: [{ version_id: after, percentage: 100 }],
  });
  expect(checkSwitch(old, old, next, undefined)).toBe(true);
  expect(checkSwitch(active, old, next, undefined)).toBe(false);
  expect(checkSwitch({ ...old, id: active.id }, old, next, undefined)).toBe(
    false,
  );
  expect(checkSwitch(active, old, next, active.id)).toBe(true);
  expect(checkSwitch(active, old, next, old.id)).toBe(false);
  expect(checkSwitch({ ...old, id: active.id }, old, next, active.id)).toBe(
    false,
  );
});

test("a lost response needs matching deployment history and approval", () => {
  const parent = Schema.decodeUnknownSync(Deployment)(previous);
  const dest = Version.make(after);
  const active = Schema.decodeSync(Deployment)({
    id: after,
    versions: [{ version_id: after, percentage: 100 }],
  });
  const history = { active, parent, message: "Laranja promote pin" };
  expect(observedSwitch(history, parent, dest, history.message)).toBe(true);
  expect(
    observedSwitch(
      { ...history, parent: undefined },
      parent,
      dest,
      history.message,
    ),
  ).toBe(false);
  expect(
    observedSwitch(
      { ...history, parent: active },
      parent,
      dest,
      history.message,
    ),
  ).toBe(false);
  expect(observedSwitch(history, parent, dest, "another approval")).toBe(false);
  expect(
    observedSwitch(history, parent, Version.make(before), history.message),
  ).toBe(false);
});

test("reconciliation proves the exact live rollback, promotion and predecessor", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const digest = approval.make("a".repeat(64));
      const promotedId = Deployment.fields.id.make(
        "55555555-5555-4555-8555-555555555555",
      );
      const rollbackId = Deployment.fields.id.make(
        "66666666-6666-4666-8666-666666666666",
      );
      const plan = {
        previous: yield* Schema.decodeUnknownEffect(Deployment)(previous),
        next: Version.make(after),
      };
      const promoted = {
        id: promotedId,
        versions: [{ version_id: after, percentage: 100 }],
        annotations: { "workers/message": "Laranja promote " + digest },
      };
      const rollback = {
        ...previous,
        id: rollbackId,
        annotations: { "workers/message": "Laranja rollback " + digest },
      };
      const reconcile = (
        deployments: readonly unknown[],
        promotion = promotedId,
      ) =>
        deploymentHistory({ deployments }).pipe(
          Effect.map((history) =>
            reconciledRollback(history, plan, digest, promotion),
          ),
        );
      const chain = [rollback, promoted, previous];
      expect(yield* reconcile(chain)).toBe(rollbackId);
      expect(yield* reconcile(chain, plan.previous.id)).toBeUndefined();
      const unrelated = { "workers/message": "Laranja rollback different" };
      const split = [
        { version_id: before, percentage: 90 },
        { version_id: after, percentage: 10 },
      ];
      for (const deployments of [
        [promoted, previous],
        [rollback, promoted],
        [rollback, previous, promoted],
        [rollback, { ...promoted, annotations: unrelated }, previous],
        [{ ...rollback, annotations: unrelated }, promoted, previous],
        [{ ...rollback, id: previous.id }, promoted, previous],
        [{ ...rollback, versions: promoted.versions }, promoted, previous],
        [rollback, { ...promoted, versions: previous.versions }, previous],
        [rollback, promoted, { ...previous, id: rollbackId }],
        [rollback, promoted, { ...previous, versions: promoted.versions }],
        [rollback, promoted, { ...previous, versions: split }],
        [rollback, { ...promoted, versions: split }, previous],
        [previous, ...chain],
      ]) {
        expect(yield* reconcile(deployments)).toBeUndefined();
      }
      expect(
        (yield* Effect.flip(
          reconcile([{ ...rollback, versions: split }, promoted, previous]),
        ))._tag,
      ).toBe("SchemaError");
    }),
  ));

test("bad arguments are distinct from rejected plans and unknown traffic state", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      expect((yield* Effect.flip(selfUpdate(["stage-self"]))).phase).toBe(
        "arguments",
      );
      expect(
        (yield* Effect.flip(
          selfUpdate(["reconcile-rollback-self", "unused", "bad", after]),
        )).phase,
      ).toBe("arguments");
      expect(
        (yield* Effect.flip(
          selfUpdate(["reconcile-rollback-self", "unused", "a".repeat(64)]),
        )).phase,
      ).toBe("arguments");
    }),
  ));

test("the updater inherits and compares the complete external coordinator binding set", () => {
  const namespace = {
    name: "ENVIRONMENTS",
    type: "durable_object_namespace",
    class_name: "TrustedHost",
    script_name: "coordinator",
    namespace_id: "d".repeat(32),
  };
  const scope = {
    name: "ENVIRONMENT_SCOPE",
    type: "plain_text",
    text: "studio/welcome/production",
  };
  const epoch = { name: "ENVIRONMENT_EPOCH", type: "plain_text", text: "3" };
  const decode = (extra: readonly unknown[]) =>
    Schema.decodeUnknownSync(GatewayBundle)({
      ...legacyBundle,
      bindings: [...legacyBundle.bindings, ...extra],
    });
  const coordinated = decode([namespace, scope, epoch]);
  expect(gatewayUploadBindings(coordinated)).toEqual<readonly unknown[]>([
    ...[
      "STORE",
      "ACCESS_POLICY",
      "ENVIRONMENTS",
      "ENVIRONMENT_SCOPE",
      "ENVIRONMENT_EPOCH",
    ].map((name) => ({ name, type: "inherit", version_id: before })),
    versionBinding,
  ]);
  expect(
    preservesGatewayBindings(coordinated, decode([epoch, scope, namespace])),
  ).toBe(true);
  for (const changed of [
    [],
    [namespace, scope],
    [namespace, scope, { ...epoch, text: "4" }],
    [namespace, { ...scope, text: "studio/other/production" }, epoch],
    [{ ...namespace, script_name: "other" }, scope, epoch],
    [{ ...namespace, namespace_id: "e".repeat(32) }, scope, epoch],
    [{ ...namespace, environment: "other" }, scope, epoch],
  ]) {
    expect(preservesGatewayBindings(coordinated, decode(changed))).toBe(false);
  }
  for (const bad of [
    [namespace],
    [scope],
    [epoch],
    [namespace, epoch],
    [scope, epoch],
    [namespace, scope, scope],
    [namespace, scope, { ...epoch, text: "0" }],
    [namespace, { ...scope, text: "studio/welcome/staging" }],
    [{ ...namespace, class_name: "WrongClass" }, scope],
    [{ ...namespace, type: "plain_text" }, scope],
  ]) {
    expect(
      Schema.is(GatewayBundle)({
        ...legacyBundle,
        bindings: [...legacyBundle.bindings, ...bad],
      }),
    ).toBe(false);
  }
});
