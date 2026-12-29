import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";

import { type Brand, Effect, Option, Schema } from "effect";

import { promotionMessage } from "../../src/hosts/gateway-update-history.ts";
import { hash } from "../../src/hosts/import-site.ts";
import { approval, Update } from "../../src/hosts/platform-receipts.ts";
import { initialState } from "../../src/release/index.ts";
import {
  operatorDirectory,
  standardPair,
} from "../../tests/gateway-lockout-fixture.ts";
import { Generation } from "./environment.ts";
import { request } from "./fixture.ts";
import {
  GatewayEvidencePin,
  GatewayGeneration,
  type DispatchReceipt,
  type RecoveryStatus,
  type RecoveryQuery,
  Order,
} from "./hold-contract.ts";
import {
  freshApplicationWriter,
  GatewayEvidence,
  gatewayReservation,
} from "./hold-gateway.ts";
import type { Reconciled } from "./hold-reconcile.ts";

type GatewayOnly<T extends Brand.Brand<"GatewayGeneration">> = T;
type IncidentOnly<T extends Brand.Brand<"IncidentEvidencePin">> = T;
type GatewayPinOnly<T extends Brand.Brand<"GatewayEvidencePin">> = T;
export type GatewayContract = [
  GatewayPinOnly<NonNullable<typeof Order.Type.gatewayEvidence>>,
  // @ts-expect-error An incident cannot witness a gateway installation.
  GatewayPinOnly<NonNullable<typeof Order.Type.incidentEvidence>>,
  GatewayOnly<typeof DispatchReceipt.Type.gateway.base.generation>,
  GatewayOnly<typeof DispatchReceipt.Type.gateway.generation>,
  GatewayOnly<typeof Reconciled.Type.gateway.generation>,
  GatewayOnly<typeof RecoveryStatus.Type.gateway.restored.generation>,
  IncidentOnly<typeof RecoveryQuery.Type.incidentEvidence>,
  IncidentOnly<typeof RecoveryStatus.Type.incidentEvidence>,
  // @ts-expect-error The gateway witness cannot identify an incident.
  IncidentOnly<typeof GatewayEvidencePin.Type>,
];

test("the held application must have a fresh writer with no handover or import", () => {
  const values = new Map<string, unknown>([["original", initialState]]);
  expect(freshApplicationWriter(values, false, undefined)).toBe(true);
  expect(freshApplicationWriter(values, true, undefined)).toBe(false);
  expect(
    freshApplicationWriter(values, false, "studio/welcome/production"),
  ).toBe(false);
  values.set("handover:fence", {});
  expect(freshApplicationWriter(values, false, undefined)).toBe(false);
  values.delete("handover:fence");
  values.set("original", {
    generation: 1,
    current: "c".repeat(64),
    previous: null,
  });
  expect(freshApplicationWriter(values, false, undefined)).toBe(false);
  values.delete("original");
  expect(freshApplicationWriter(values, false, undefined)).toBe(false);
});

test("only a witnessed installation and its exact first promotion can establish a gateway base", () =>
  Effect.runPromise(
    Effect.gen(function* () {
      const {
        installationReceipt: installation,
        promotionHistory: deployments,
        candidate,
        expectedReceipt,
      } = standardPair;
      const plan = readFileSync(
        standardPair.approve(yield* operatorDirectory),
        "utf8",
      );
      const observedAt = 1_800_000_000_000;
      const promotion = {
        action: "promoted",
        approval: expectedReceipt.approval,
        version: candidate.version,
        deployment: deployments[0]?.id,
      };
      const original = {
        installation,
        plan,
        promotion,
        deployments,
        observedAt,
      };
      const decode = Schema.decodeUnknownOption(GatewayEvidence, {
        onExcessProperty: "error",
      });
      for (const changed of [
        { installation: undefined },
        { installation: { ...installation, kind: "Migrated" } },
        { generation: 1 },
        { deployments: deployments.slice(0, 1) },
        { deployments: [...deployments, installation.deployment] },
      ])
        expect(Option.isNone(decode({ ...original, ...changed }))).toBe(true);
      for (const wrong of [-1, 0.1, 3, "1"])
        expect(Schema.is(GatewayGeneration)(wrong)).toBe(false);

      const evidence = Option.getOrThrow(decode(original));
      const encode = Schema.encodeEffect(
        Schema.fromJsonString(GatewayEvidence),
      );
      const bytes = new TextEncoder().encode(yield* encode(evidence));
      const order = yield* Schema.decodeUnknownEffect(Order)({
        target: {
          scope: installation.scope,
          operation: request.operation,
          plan: request.plan,
          generation: 17,
        },
        deployment: promotion.deployment,
        approval: promotion.approval,
        gatewayEvidence: hash(bytes),
        operator: request.actor,
        policyVersion: "policy-1",
        expires: observedAt + 60000,
      });
      const good = yield* gatewayReservation(bytes, order, observedAt + 30000);
      expect(good.generation).toBe(GatewayGeneration.make(2));
      expect(order.target.generation).toBe(Generation.make(17));
      const [active, parent] = evidence.deployments;
      for (const changed of [
        { observedAt: observedAt + 1 },
        { observedAt: observedAt - 30001 },
        { plan: plan + " " },
        { installation: { ...installation, scope: "studio/other/production" } },
        { installation: { ...installation, digest: candidate.digest } },
        { installation: { ...installation, worker: "c".repeat(32) } },
        { installation: { ...installation, account: "c".repeat(32) } },
        { installation: { ...installation, name: "laranja-other" } },
        { installation: { ...installation, bucket: "other-archive" } },
        {
          installation: {
            ...installation,
            deployment: { ...parent, versions: active.versions },
          },
        },
        { promotion: { ...promotion, deployment: expectedReceipt.deployment } },
        { promotion: { ...promotion, action: "rolled-back" } },
        { promotion: { ...promotion, version: expectedReceipt.version } },
        {
          deployments: [
            { ...active, annotations: { "workers/message": "other" } },
            parent,
          ],
        },
        { deployments: [{ ...active, versions: parent.versions }, parent] },
        { deployments: [active, { ...parent, versions: active.versions }] },
      ]) {
        const bad = Option.getOrThrow(decode({ ...original, ...changed }));
        const other = new TextEncoder().encode(yield* encode(bad));
        const matched = {
          ...order,
          gatewayEvidence: GatewayEvidencePin.make(hash(other)),
        };
        expect(
          (yield* Effect.flip(gatewayReservation(other, matched, observedAt)))
            .status,
        ).toBe(409);
      }
      const codec = Schema.fromJsonString(Update);
      const update = yield* Schema.decodeEffect(codec)(plan);
      const { resources, ...without } = update.lease;
      expect(resources).toBeDefined();
      const retiring = yield* Schema.encodeEffect(codec)({
        ...update,
        lease: { ...update.lease, phase: "retiring" },
      });
      const incomplete = yield* Schema.encodeEffect(codec)({
        ...update,
        lease: without,
      });
      for (const [changed, status] of [
        [plan + " ", 403],
        [retiring, 409],
        [incomplete, 409],
      ] as const) {
        // Reapprove these exact bytes, including the promotion annotation.
        const digest = approval.make(hash(changed));
        const matched = new TextEncoder().encode(
          yield* encode({
            ...evidence,
            plan: changed,
            promotion: { ...evidence.promotion, approval: digest },
            deployments: [
              {
                ...active,
                annotations: { "workers/message": promotionMessage(digest) },
              },
              parent,
            ],
          }),
        );
        const rejection = yield* Effect.flip(
          gatewayReservation(
            matched,
            {
              ...order,
              approval: digest,
              gatewayEvidence: GatewayEvidencePin.make(hash(matched)),
            },
            observedAt,
          ),
        );
        expect(rejection.status).toBe(status);
      }
    }).pipe(Effect.scoped),
  ));
